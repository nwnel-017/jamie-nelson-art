import { createFlowLog } from "@server/utils/agent/http/flow-log";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireCanvaUser } from "@server/utils/auth/requireCanvaUser";
import { requireDesignRequestId } from "@server/utils/agent/http/request-id";
import { readAgentBody } from "@server/utils/agent/http/read-body";
import { agentRequestError } from "@server/utils/agent/http/errors";
import { designRequestResponse } from "@server/utils/agent/design-request";
import { createAiModel } from "@server/utils/agent/models/model-factory";
import { clarifyDesignRequest } from "@server/services/agent/requirements/clarify-requirements.service";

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
      createAiModel(config, supabase, id, user.userId, "clarification"),
    );
    log.end("analyze-and-save-answers");

    log.write("completed", { requestId: result.id, ready: result.ready, draftVersion: result.draft_version });
    return designRequestResponse(result);
  } catch (error) {
    log.fail(error);
    throw agentRequestError(error);
  }
});
