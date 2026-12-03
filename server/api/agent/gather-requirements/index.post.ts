import { createFlowLog } from "@server/utils/agent/flow-log";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireCanvaUser } from "@server/utils/auth/requireCanvaUser";
import { readAgentBody } from "@server/utils/agent/read-body";
import { agentRequestError } from "@server/utils/agent/errors";
import { designRequestResponse } from "@server/utils/agent/design-request";
import { createVerificationModel } from "@server/utils/agent/model-factory";
import { validateGatherRequirements } from "@server/utils/agent/handoff/submission-validation";
import { gatherRequirements } from "@server/services/gather-requirements.service";
import { analysisLimit } from "@server/utils/agent/analysis-config";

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
    const result = await gatherRequirements(supabase, user.userId, submission, {
      log,
      createModel: (id) => createVerificationModel(config, supabase, id, user.userId, "analysis"),
      limit: analysisLimit(config.maxAnalyzeAttempts),
    });

    log.write("completed", { requestId: result.id, ready: result.ready, draftVersion: result.draft_version });
    return designRequestResponse(result);
  } catch (error) {
    log.fail(error);
    throw agentRequestError(error, "Could not process the Canva handoff.");
  }
});
