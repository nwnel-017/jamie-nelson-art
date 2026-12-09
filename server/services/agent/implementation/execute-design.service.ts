import { budgetStop, positiveTokenCount } from "../budget/budget.service";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "#types/supabase/database";
import { getRequestWithDraft } from "@server/services/agent/requirements/design-drafts.service";
import { getClaudeModel } from "@server/utils/agent/models/claude-model";
import { HandoffError } from "@server/utils/agent/http/errors";
import {
  resolvePlanningCommit,
  type PlanningConfig,
} from "@server/utils/agent/github/workflow";
import {
  getTechnicalDesignJobForDraft,
  reserveTechnicalDesignJob,
  dispatchTechnicalJob,
  expireStaleTechnicalDesignJob,
  type TechnicalDesignJob,
} from "@server/services/agent/implementation/technical-design-jobs.service";

function implementationResponse(job: TechnicalDesignJob, draftVersion: number) {
  if (job.status === "dispatching") {
    throw new HandoffError(
      503,
      "Implementation dispatch is not confirmed. The existing job has been kept; no duplicate job will be started.",
      "DISPATCH_UNCONFIRMED",
    );
  }
  if (job.status === "failed") {
    throw new HandoffError(
      409,
      "The design implementation job failed. No automatic retry will run.",
      "PLANNING_FAILED",
    );
  }
  return {
    success: true,
    requestId: job.design_request_id,
    draft_version: draftVersion,
    jobId: job.id,
    status: job.status,
  };
}

// Confirm the Claude model exists and its context window fits the input bound.
async function resolveModel(model: string, anthropic: PlanningConfig["anthropic"]) {
  try {
    const info = await getClaudeModel(model, anthropic.apiKey);
    if (info.max_input_tokens > positiveTokenCount(anthropic.inputBound)) {
      throw new Error("Claude context window exceeds the configured input bound");
    }
    return info.id;
  } catch {
    throw new HandoffError(
      503,
      "Confirm the configured Claude model, Anthropic API key, and planning input bound.",
      "PLANNING_NOT_CONFIGURED",
    );
  }
}

export async function executeDesignRequest(
  supabase: SupabaseClient<Database>,
  id: string,
  userId: string,
  config: PlanningConfig,
) {
  const request = await getRequestWithDraft(supabase, id, userId);
  if (request.budget_status === "stopped") throw budgetStop();
  if (
    request.analysis_status !== "completed" ||
    !request.ready ||
    !request.draft?.ready
  ) {
    throw new HandoffError(
      409,
      "Requirements must be understood before approval.",
      "PLAN_NOT_READY",
    );
  }
  // A repeat approval must reuse the job even when GitHub is temporarily unavailable.
  const existing = await getTechnicalDesignJobForDraft(
    supabase,
    request.draft.id,
  );
  // returns success when a job is running
  if (existing)
    return implementationResponse(
      await expireStaleTechnicalDesignJob(supabase, existing),
      request.draft.version,
    );

  const model = await resolveModel(config.model, config.anthropic);
  const repositorySha = await resolvePlanningCommit(config, id);
  const { created, job } = await reserveTechnicalDesignJob(supabase, {
    requestId: id,
    userId,
    repositorySha,
    promptVersion: config.promptVersion,
    model,
  });
  if (!created) return implementationResponse(job, request.draft.version);
  // begin code execution
  await dispatchTechnicalJob(supabase, config, job.id, id);
  // The worker may have claimed or finished before the dispatch response arrived.
  const dispatched = await getTechnicalDesignJobForDraft(
    supabase,
    job.design_analysis_id,
  );
  if (!dispatched)
    throw new HandoffError(500, "The design job is unavailable.");
  return implementationResponse(dispatched, request.draft.version);
}
