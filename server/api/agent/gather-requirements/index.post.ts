import { createFlowLog } from "@server/utils/agent/http/flow-log";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireCanvaUser } from "@server/utils/auth/requireCanvaUser";
import { readAgentBody } from "@server/utils/agent/http/read-body";
import { agentRequestError } from "@server/utils/agent/http/errors";
import { designRequestResponse } from "@server/utils/agent/design-request";
import { createAiModel } from "@server/utils/agent/models/model-factory";
import { validateGatherRequirements } from "@server/utils/agent/handoff/submission-validation";
import { gatherRequirements } from "@server/services/agent/requirements/gather-requirements.service";

export default defineEventHandler(async (event) => {
  const log = createFlowLog("gather-requirements");
  setHeader(event, "x-publisher-trace-id", log.traceId);
  try {
    const config = useRuntimeConfig(event);
    log.start("authenticate");
    const user = await requireCanvaUser(event, config);
    log.end("authenticate");

    log.start("read-body");
    const body = await readAgentBody(event);
    log.end("read-body");

    log.start("validate-and-download-export");
    const submission = await validateGatherRequirements(body, config);
    log.end("validate-and-download-export");
    const supabase = serverSupabaseServiceRole<Database>(event);

    log.write("provider.selected", { provider: config.aiProvider });
    const model = createAiModel(config, supabase, submission.submissionId, user.userId, "analysis");
    log.start("analyze");
    const result = await gatherRequirements(supabase, user.userId, submission, model);
    log.end("analyze");

    log.write("completed", { requestId: result.id, ready: result.ready, draftVersion: result.draft_version });
    return designRequestResponse(result);
  } catch (error) {
    log.fail(error);
    throw agentRequestError(error, "Could not process the Canva handoff.");
  }
});
