import { createFlowLog } from "@server/utils/agent/http/flow-log";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireCanvaUser } from "@server/utils/auth/requireCanvaUser";
import { requireDesignRequestId } from "@server/utils/agent/http/request-id";
import { agentRequestError } from "@server/utils/agent/http/errors";
import { readPlanningConfig } from "@server/utils/agent/planning/github-planning";
import { executeDesignRequest } from "@server/services/agent/implementation/execute-design.service";

export default defineEventHandler(async (event) => {
  const log = createFlowLog("approve");
  setHeader(event, "x-publisher-trace-id", log.traceId);
  try {
    setHeader(event, "cache-control", "no-store");
    log.start("authenticate");
    const user = await requireCanvaUser(event);
    log.end("authenticate");
    const id = requireDesignRequestId(event);
    const supabase = serverSupabaseServiceRole<Database>(event);

    const config = readPlanningConfig(useRuntimeConfig(event));
    log.start("queue-design-implementation");
    const result = await executeDesignRequest(
      supabase,
      id,
      user.userId,
      config,
    );
    log.end("queue-design-implementation");
    setResponseStatus(event, 202);
    log.write("completed", { requestId: id, jobId: result.jobId });
    return result;
  } catch (error) {
    log.fail(error);
    throw agentRequestError(error);
  }
});
