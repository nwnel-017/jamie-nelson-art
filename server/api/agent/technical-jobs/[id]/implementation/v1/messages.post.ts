import { getHeader } from "h3";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireDesignRequestId } from "@server/utils/agent/http/request-id";
import { readAgentBody } from "@server/utils/agent/http/read-body";
import { agentRequestError, HandoffError } from "@server/utils/agent/http/errors";
import { verifyWorker, workerBudget } from "@server/services/agent/budget/worker-budget.service";
import { budgetMessages } from "@server/services/agent/budget/messages.service";

export default defineEventHandler(async (event) => {
  try {
    setHeader(event, "cache-control", "no-store");
    if (getHeader(event, "upgrade")) throw new HandoffError(415, "Only HTTP Messages requests are supported.");
    const id = requireDesignRequestId(event);
    const run = await verifyWorker(getHeader(event, "authorization")?.replace(/^Bearer /i, "") ?? "", id);
    const client = serverSupabaseServiceRole<Database>(event);
    // Admission itself owns overlap handling; inspection must not disturb an active call.
    const { job, owner } = await workerBudget(client, id, run, false, true);
    if (job.implementation_runner !== "claude-code") throw new HandoffError(403, "This job requires Codex.");
    const body = await readAgentBody(event, 16 * 1024 * 1024, "Implementation request too large.") as Record<string, unknown>;
    const config = useRuntimeConfig(event);
    return await budgetMessages({
      model: job.model,
      apiKey: config.anthropicApiKey,
      inputBound: config.planningInputTokenBound,
      outputCap: config.aiMaxOutputTokens,
    }, client, job.design_request_id, owner, "implementation", body, getHeader(event, "anthropic-beta"));
  } catch (error) { throw agentRequestError(error, "Implementation inference stopped."); }
});
