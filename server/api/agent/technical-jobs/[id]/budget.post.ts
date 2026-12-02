import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireGitHubWorker } from "@server/utils/auth/requireGitHubWorker";
import { requireDesignRequestId } from "@server/utils/agent/request-id";
import { readPlanningConfig } from "@server/utils/agent/planning/github-planning";
import { agentRequestError, HandoffError } from "@server/utils/agent/errors";
import { readAgentBody } from "@server/utils/agent/read-body";
import { callBudgetRpc, budgetStop, allowance } from "@server/services/design-budget.service";
import { authorizeWorker, workerBudget } from "@server/services/design-worker-budget.service";

export default defineEventHandler(async (event) => {
  try {
    setHeader(event, "cache-control", "no-store");
    const worker = await requireGitHubWorker(event, readPlanningConfig(useRuntimeConfig(event)));
    const id = requireDesignRequestId(event);
    const body = await readAgentBody(event, 1024, "Invalid budget action.") as { action?: string };
    const client = serverSupabaseServiceRole<Database>(event);
    if (body.action === "authorize") return await authorizeWorker(client, id, worker);
    if (!["complete", "dispatch"].includes(body.action ?? "")) throw new HandoffError(422, "Invalid budget action.");
    const { job, owner } = await workerBudget(client, id, worker, true);
    if (body.action === "dispatch") {
      const budget = await callBudgetRpc(client, "check_budget_for_dispatch", { p_id: job.design_request_id, p_owner: owner, p_allowance: allowance(), p_model: job.model });
      if (budget.status !== "running") throw budgetStop();
    }
    return { success: true };
  } catch (error) { throw agentRequestError(error, "Could not authorize implementation spending."); }
});
