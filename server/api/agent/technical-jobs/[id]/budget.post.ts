import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireGitHubWorker } from "@server/utils/auth/requireGitHubWorker";
import { requireDesignRequestId } from "@server/utils/agent/http/request-id";
import { readPlanningConnection } from "@server/utils/agent/github/workflow";
import { agentRequestError, HandoffError } from "@server/utils/agent/http/errors";
import { readAgentBody } from "@server/utils/agent/http/read-body";
import { authorizeWorker, workerBudget } from "@server/services/agent/budget/worker-budget.service";

export default defineEventHandler(async (event) => {
  try {
    setHeader(event, "cache-control", "no-store");
    const runtime = useRuntimeConfig(event);
    const worker = await requireGitHubWorker(event, readPlanningConnection(runtime));
    const id = requireDesignRequestId(event);
    const body = await readAgentBody(event, 1024, "Invalid budget action.") as { action?: string };
    const client = serverSupabaseServiceRole<Database>(event);
    if (body.action === "authorize") return await authorizeWorker(client, id, worker);
    if (body.action !== "complete") throw new HandoffError(422, "Invalid budget action.");
    await workerBudget(client, id, worker, true);
    return { success: true };
  } catch (error) { throw agentRequestError(error, "Could not authorize implementation spending."); }
});
