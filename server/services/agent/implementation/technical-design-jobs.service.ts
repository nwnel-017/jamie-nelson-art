import { workerBudget } from "../budget/worker-budget.service";
import { budgetStopMessage } from "../budget/budget.service";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "#types/supabase/database";
import { HandoffError } from "@server/utils/agent/http/errors";
import {
  dispatchImplementationWorkflow,
  requirePlanningPullRequest,
  type PlanningConfig,
  type PlanningConnection,
} from "@server/utils/agent/github/workflow";

type Client = SupabaseClient<Database>;
export type TechnicalDesignJob =
  Database["public"]["Tables"]["technical_design_jobs"]["Row"];
export type PlanningRun = { runId: string; runAttempt: number };

export async function getTechnicalDesignJobForDraft(
  supabase: Client,
  analysisId: string,
): Promise<TechnicalDesignJob | null> {
  const { data, error } = await supabase
    .from("technical_design_jobs")
    .select("*")
    .eq("design_analysis_id", analysisId)
    .eq("revision", 0)
    .maybeSingle();
  if (error)
    throw new HandoffError(500, "Could not load the design implementation job.");
  return data;
}

// Longer than the workflow's job time limits, so a live run is never expired.
const JOB_TIMEOUT_MINUTES = 120;

// Fail a job whose GitHub run stopped without reporting a result.
export async function expireStaleTechnicalDesignJob(
  supabase: Client,
  job: TechnicalDesignJob,
  timeoutMinutes = JOB_TIMEOUT_MINUTES,
): Promise<TechnicalDesignJob> {
  if (!["dispatching", "queued", "running"].includes(job.status)) return job;
  const { data, error } = await supabase.rpc("expire_technical_design_job", {
    p_job_id: job.id,
    p_timeout_minutes: timeoutMinutes,
  });
  if (error || !data)
    throw new HandoffError(500, "Could not check the design implementation job.");
  return data as unknown as TechnicalDesignJob;
}

export async function reserveTechnicalDesignJob(
  supabase: Client,
  input: {
    requestId: string;
    userId: string;
    repositorySha: string;
    promptVersion: string;
    model: string;
  },
): Promise<{ created: boolean; job: TechnicalDesignJob }> {
  const { data, error } = await supabase.rpc("reserve_technical_design_job", {
    p_request_id: input.requestId,
    p_user_id: input.userId,
    p_repository_sha: input.repositorySha,
    p_prompt_version: input.promptVersion,
    p_model: input.model,
  });
  if (error)
    throw new HandoffError(500, "Could not reserve a design implementation job.");
  const result = data as { state: string; job?: TechnicalDesignJob };
  if (result?.state === "not_found")
    throw new HandoffError(404, "Design request not found.");
  if (result?.state === "discarded")
    throw new HandoffError(409, "This design was discarded.");
  if (result?.state === "not_ready")
    throw new HandoffError(
      409,
      "Requirements must be understood before approval.",
      "PLAN_NOT_READY",
    );
  if (!result?.job || !["created", "existing"].includes(result.state))
    throw new HandoffError(500, "Invalid design implementation reservation.");
  return { created: result.state === "created", job: result.job };
}

async function recordDispatch(
  supabase: Client,
  jobId: string,
  failed: boolean,
  runId: string | null,
): Promise<void> {
  const { error } = await supabase.rpc("record_technical_design_job_dispatch", {
    p_job_id: jobId,
    p_run_id: runId,
    p_failed: failed,
  });
  if (error)
    throw new HandoffError(
      500,
      "Could not record the planning workflow dispatch.",
    );
}

export function markTechnicalJobDispatched(
  supabase: Client,
  jobId: string,
  runId: string,
) {
  return recordDispatch(supabase, jobId, false, runId);
}

function markTechnicalJobDispatchFailed(supabase: Client, jobId: string) {
  return recordDispatch(supabase, jobId, true, null);
}

export async function dispatchTechnicalJob(
  supabase: Client,
  config: PlanningConfig,
  jobId: string,
  designId: string,
) {
  let runId: string;
  try {
    ({ runId } = await dispatchImplementationWorkflow(config, jobId, designId));
  } catch (error) {
    // A network error may mean GitHub accepted the workflow. Keep dispatching
    // and let its worker claim the same job; never automatically dispatch again.
    if (error instanceof HandoffError && error.code === "DISPATCH_FAILED")
      await markTechnicalJobDispatchFailed(supabase, jobId);
    throw error;
  }
  await markTechnicalJobDispatched(supabase, jobId, runId);
}

export async function claimTechnicalDesignJob(
  supabase: Client,
  jobId: string,
  run: PlanningRun,
) {
  const { data, error } = await supabase.rpc("claim_technical_design_job", {
    p_job_id: jobId,
    p_run_id: run.runId,
    p_run_attempt: run.runAttempt,
  });
  if (error)
    throw new HandoffError(500, "Could not claim the design implementation job.");
  return data as {
    claimed: boolean;
    job?: TechnicalDesignJob;
    designRequest?: {
      id: string;
      instructions: string;
      design_image: string;
      change_options: string[];
      draft_version: number;
      requirements: string[];
      plan: Json;
      answers: Json;
    };
  };
}

export async function finishTechnicalDesignJob(
  supabase: Client,
  jobId: string,
  run: PlanningRun,
) {
  await workerBudget(supabase, jobId, run, true);
  const { data, error } = await supabase.rpc("finish_technical_design_job", {
    p_job_id: jobId,
    p_run_id: run.runId,
    p_run_attempt: run.runAttempt,
  });
  if (error)
    throw new HandoffError(500, "Could not record implementation outcome.");
  if (!data)
    throw new HandoffError(
      409,
      "This workflow does not own an active design job.",
      "PLANNING_JOB_CONFLICT",
    );
  return { success: true };
}

export async function recordTechnicalDesignPublication(
  supabase: Client,
  jobId: string,
  run: PlanningRun,
  publication: { prNumber: number; head: string },
  config: PlanningConnection,
) {
  const { job } = await workerBudget(supabase, jobId, run, true);
  await requirePlanningPullRequest(config, { ...publication, designId: job.design_request_id });
  const { data, error } = await supabase.rpc("record_technical_design_publication", {
    p_job_id: jobId,
    p_run_id: run.runId,
    p_run_attempt: run.runAttempt,
    p_pr_number: publication.prNumber,
    p_head_sha: publication.head,
  });
  if (error) throw new HandoffError(500, "Could not record the design pull request.");
  if (!data) throw new HandoffError(409, "This workflow cannot change the recorded design pull request.");
}

export async function failTechnicalDesignJob(
  supabase: Client,
  jobId: string,
  run: PlanningRun,
) {
  let message = "Design implementation failed. No automatic retry will run.";
  try { await workerBudget(supabase, jobId, run, true); } catch { message = budgetStopMessage; }
  const { data, error } = await supabase.rpc("fail_technical_design_job", {
    p_job_id: jobId,
    p_run_id: run.runId,
    p_run_attempt: run.runAttempt,
    p_error: message,
  });
  if (error)
    throw new HandoffError(
      500,
      "Could not record the design implementation failure.",
    );
  if (!data)
    throw new HandoffError(
      409,
      "This workflow does not own an active design job.",
      "PLANNING_JOB_CONFLICT",
    );
  return { success: true };
}
