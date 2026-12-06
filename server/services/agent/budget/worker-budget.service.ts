import { SignJWT, jwtVerify } from "jose";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "#types/supabase/database";
import { HandoffError } from "@server/utils/agent/http/errors";
import { inspectBudget, markBudgetUsageUncertain, stopBudget, authorizeBudgetWorker, completeBudgetWorker, inspectBudgetWorker, budgetStop, allowance } from "./budget.service";
import type { PlanningRun } from "../implementation/technical-design-jobs.service";

function signingKey() {
  const secret = process.env.AI_DESIGN_WORKER_SECRET ?? "";
  if (secret.length < 32) throw budgetStop();
  return new TextEncoder().encode(secret);
}

export async function workerBudget(client: SupabaseClient<Database>, jobId: string, run: PlanningRun, completion = false, admission = false) {
  const { data: job, error } = await client.from("technical_design_jobs").select("*").eq("id", jobId).single();
  if (error || !job || job.github_run_id !== run.runId || job.github_run_attempt !== run.runAttempt || (job.status !== "running" && !(completion && job.status === "completed")))
    throw new HandoffError(403, "This workflow does not own an active design job.");
  const { data: update } = await client.from("design_requests").select("canva_user_id").eq("id", job.design_request_id).single();
  if (!update?.canva_user_id) throw budgetStop();
  const owner = update.canva_user_id;
  const budget = await inspectBudget(client, { p_id: job.design_request_id, p_owner: owner });
  if (!completion && !admission && budget.status === "running" && budget.reservation)
    throw new HandoffError(409, "An implementation call is already active.", "BUDGET_IN_PROGRESS");
  if (budget.status !== "running" || (!admission && budget.reservation) || (completion && !(budget.stages as Record<string, unknown> | undefined)?.implementation)) {
    // Unresolved usage must never be interpreted as successful completion.
    if (budget.reservation && typeof budget.reservation === "object" && !Array.isArray(budget.reservation))
      await markBudgetUsageUncertain(client, { p_id: job.design_request_id, p_owner: owner, p_request_id: typeof budget.reservation.request_id === "string" ? budget.reservation.request_id : "" });
    else if (budget.status === "running") await stopBudget(client, { p_id: job.design_request_id, p_owner: owner, p_reason: "missing_implementation_usage" });
    throw budgetStop();
  }
  return { job, owner, budget };
}

export async function authorizeWorker(client: SupabaseClient<Database>, jobId: string, run: PlanningRun) {
  await workerBudget(client, jobId, run);
  const token = await new SignJWT({ runId: run.runId, runAttempt: run.runAttempt })
    .setProtectedHeader({ alg: "HS256" }).setSubject(jobId).setAudience("design-implementation")
    .setIssuedAt().setExpirationTime("1h").sign(signingKey());
  return { token: Buffer.from(token).toString("base64url") };
}

export async function verifyWorker(token: string, jobId: string): Promise<PlanningRun> {
  try {
    if (token.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(token)) throw new Error();
    const { payload } = await jwtVerify(Buffer.from(token, "base64url").toString("utf8"), signingKey(), { algorithms: ["HS256"], audience: "design-implementation", subject: jobId });
    if (typeof payload.runId !== "string" || payload.runAttempt !== 1) throw new Error();
    return { runId: payload.runId, runAttempt: 1 };
  } catch { throw new HandoffError(401, "Invalid implementation spending authorization."); }
}

export type VerificationScope = PlanningRun & { head: string; contextRunId: string; prNumber: number };

export function verificationScope(run: VerificationScope) {
  return `${run.runId}:${run.runAttempt}:verification:${run.head}`;
}

export async function verificationBudget(client: SupabaseClient<Database>, jobId: string, run: VerificationScope, action: "authorize" | "complete" | "inspect", inputBound = 0) {
  const { data: job } = await client.from("technical_design_jobs").select("*").eq("id", jobId).single();
  if (
    !job ||
    job.status !== "completed" ||
    job.github_run_id !== run.contextRunId ||
    job.published_pr_number !== run.prNumber ||
    job.published_head_sha !== run.head ||
    run.runAttempt !== 1
  )
    throw new HandoffError(403, "Verification must match the published design commit.");
  const { data: update } = await client.from("design_requests").select("canva_user_id").eq("id", job.design_request_id).single();
  if (!update?.canva_user_id) throw budgetStop();
  const owner = update.canva_user_id;
  const scopeArgs = { p_id: job.design_request_id, p_owner: owner, p_scope: verificationScope(run) };
  let budget;
  if (action === "authorize") {
    budget = await authorizeBudgetWorker(client, {
      ...scopeArgs, p_allowance: allowance(), p_input_bound: inputBound,
      p_run_id: run.runId, p_stage: "verification", p_head: run.head,
    });
  } else if (action === "complete") {
    budget = await completeBudgetWorker(client, scopeArgs);
  } else {
    budget = await inspectBudgetWorker(client, scopeArgs);
  }
  if (budget.state === "conflict") throw new HandoffError(409, "Another verification stage owns this update.");
  if (budget.status !== "running") throw budgetStop();
  const scope = budget.worker as { complete?: boolean } | undefined;
  if (action === "inspect" && scope?.complete) throw new HandoffError(403, "This verification stage has finished.");
  return { job, owner, budget };
}

export async function authorizeVerification(client: SupabaseClient<Database>, jobId: string, run: VerificationScope, inputBound: number) {
  const { job } = await verificationBudget(client, jobId, run, "authorize", inputBound);
  const token = await new SignJWT({ ...run }).setProtectedHeader({ alg: "HS256" })
    .setSubject(jobId).setAudience("design-verification").setIssuedAt().setExpirationTime("1h").sign(signingKey());
  return { token: Buffer.from(token).toString("base64url"), model: job.verification_model ?? job.model, runner: job.verification_runner };
}

export async function verifyVerification(token: string, jobId: string): Promise<VerificationScope> {
  try {
    if (token.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(token)) throw new Error();
    const { payload } = await jwtVerify(Buffer.from(token, "base64url").toString("utf8"), signingKey(), { algorithms: ["HS256"], audience: "design-verification", subject: jobId });
    if (typeof payload.runId !== "string" || payload.runAttempt !== 1 || typeof payload.head !== "string" || typeof payload.contextRunId !== "string" || typeof payload.prNumber !== "number") throw new Error();
    return payload as VerificationScope;
  } catch { throw new HandoffError(401, "Invalid verification spending authorization."); }
}
