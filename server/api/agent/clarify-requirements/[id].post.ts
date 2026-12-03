import { createFlowLog } from "@server/utils/agent/flow-log";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireCanvaUser } from "@server/utils/auth/requireCanvaUser";
import { requireDesignRequestId } from "@server/utils/agent/request-id";
import { readAgentBody } from "@server/utils/agent/read-body";
import { agentRequestError } from "@server/utils/agent/errors";
import { designRequestResponse } from "@server/utils/agent/design-request";
import { createVerificationModel } from "@server/utils/agent/model-factory";
import { clarifyDesignRequest } from "@server/services/clarify-requirements.service";
import { analysisLimit } from "@server/utils/agent/analysis-config";

export default defineEventHandler(async (event) => {
  const log = createFlowLog("clarify-requirements");
  setHeader(event, "x-publisher-trace-id", log.traceId);
  try {
    setHeader(event, "cache-control", "no-store");
    const config = useRuntimeConfig(event);
    log.start("authenticate");
    const user = await requireCanvaUser(event, config);
    log.end("authenticate");
    const id = requireDesignRequestId(event);
    const body = await readAgentBody(
      event,
      512 * 1024,
      "Request payload exceeds 512 KB.",
    );
    const supabase = serverSupabaseServiceRole<Database>(event);

    log.start("analyze-and-save-answers");
    const result = await clarifyDesignRequest(
      supabase,
      id,
      user.userId,
      body,
      createVerificationModel(config, supabase, id, user.userId, "clarification"),
      analysisLimit(config.maxAnalyzeAttempts),
    );
    log.end("analyze-and-save-answers");

    log.write("completed", { requestId: result.id, ready: result.ready, draftVersion: result.draft_version });
    return designRequestResponse(result);
  } catch (error) {
    log.fail(error);
    throw agentRequestError(error);
  }
});
