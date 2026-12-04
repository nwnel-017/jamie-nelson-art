import { z } from "zod";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireGitHubWorker } from "@server/utils/auth/requireGitHubWorker";
import { requireDesignRequestId } from "@server/utils/agent/http/request-id";
import { readPlanningConfig } from "@server/utils/agent/planning/github-planning";
import { agentRequestError, HandoffError } from "@server/utils/agent/http/errors";
import { readAgentBody } from "@server/utils/agent/http/read-body";
import { checkBudgetForDispatch, budgetStop, allowance, positiveTokenCount } from "@server/services/agent/budget/budget.service";
import { authorizeVerification, verificationBudget } from "@server/services/agent/budget/worker-budget.service";

const schema = z.object({
  action: z.enum(["authorize", "complete", "dispatch"]), stage: z.enum(["verification", "repair"]),
  head: z.string().regex(/^[0-9a-f]{40}$/), contextRunId: z.string().regex(/^[1-9][0-9]*$/),
  prNumber: z.number().int().positive().safe(),
}).strict();

export default defineEventHandler(async (event) => {
  try {
    setHeader(event, "cache-control", "no-store");
    const runtime = useRuntimeConfig(event);
    const config = readPlanningConfig(runtime);
    const identity = await requireGitHubWorker(event, config, "verification");
    const id = requireDesignRequestId(event);
    const parsed = schema.safeParse(await readAgentBody(event, 2048, "Invalid verification budget action."));
    if (!parsed.success) throw new HandoffError(422, "Invalid verification budget action.");
    const { action, ...scope } = parsed.data;
    const client = serverSupabaseServiceRole<Database>(event);
    const { data: job } = await client.from("technical_design_jobs").select("design_request_id").eq("id", id).single();
    const response = await fetch(`https://api.github.com/repos/${config.repository}/pulls/${scope.prNumber}`, {
      headers: { Authorization: `Bearer ${config.token}`, Accept: "application/vnd.github+json" }, redirect: "error",
    });
    const pr = response.ok ? await response.json() : null;
    if (!job || pr?.state !== "open" || pr.head?.sha !== scope.head || pr.head?.ref !== `agent/design-${job.design_request_id}` || pr.head?.repo?.full_name !== config.repository)
      throw new HandoffError(403, "Verification must match the current design pull request.");
    const run = { ...identity, ...scope };
    if (action === "authorize") return await authorizeVerification(client, id, run, positiveTokenCount(runtime.planningInputTokenBound));
    const verified = await verificationBudget(client, id, run, "complete");
    if (action === "dispatch") {
      const budget = await checkBudgetForDispatch(client, { p_id: verified.job.design_request_id, p_owner: verified.owner, p_allowance: allowance(), p_input_bound: positiveTokenCount(runtime.planningInputTokenBound) });
      if (budget.status !== "running") throw budgetStop();
    }
    return { success: true };
  } catch (error) { throw agentRequestError(error, "Verification spending stopped. Contact the developer."); }
});
