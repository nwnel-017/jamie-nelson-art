import { z } from "zod";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireGitHubWorker } from "@server/utils/auth/requireGitHubWorker";
import { requireDesignRequestId } from "@server/utils/agent/http/request-id";
import { readPlanningConnection, requirePlanningPullRequest } from "@server/utils/agent/github/workflow";
import { agentRequestError, HandoffError } from "@server/utils/agent/http/errors";
import { readAgentBody } from "@server/utils/agent/http/read-body";
import { positiveTokenCount } from "@server/services/agent/budget/budget.service";
import { authorizeVerification, verificationBudget } from "@server/services/agent/budget/worker-budget.service";

const schema = z.object({
  action: z.enum(["authorize", "complete"]), stage: z.literal("verification").optional(),
  head: z.string().regex(/^[0-9a-f]{40}$/), contextRunId: z.string().regex(/^[1-9][0-9]*$/),
  prNumber: z.number().int().positive().safe(),
}).strict();

export default defineEventHandler(async (event) => {
  try {
    setHeader(event, "cache-control", "no-store");
    const runtime = useRuntimeConfig(event);
    const config = readPlanningConnection(runtime);
    const identity = await requireGitHubWorker(event, config, "verification");
    const id = requireDesignRequestId(event);
    const parsed = schema.safeParse(await readAgentBody(event, 2048, "Invalid verification budget action."));
    if (!parsed.success) throw new HandoffError(422, "Invalid verification budget action.");
    const { action, head, contextRunId, prNumber } = parsed.data;
    const scope = { head, contextRunId, prNumber };
    const client = serverSupabaseServiceRole<Database>(event);
    const { data: job } = await client.from("technical_design_jobs").select("design_request_id").eq("id", id).single();
    if (!job)
      throw new HandoffError(403, "Verification must match the current design pull request.");
    await requirePlanningPullRequest(config, { designId: job.design_request_id, prNumber: scope.prNumber, head: scope.head });
    const run = { ...identity, ...scope };
    if (action === "authorize") return await authorizeVerification(client, id, run, positiveTokenCount(runtime.planningInputTokenBound));
    await verificationBudget(client, id, run, "complete");
    return { success: true };
  } catch (error) { throw agentRequestError(error, "Verification spending stopped. Contact the developer."); }
});
