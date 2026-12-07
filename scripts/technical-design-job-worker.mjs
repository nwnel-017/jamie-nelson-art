// This script connects the GitHub Actions workflow to the technical job backend.
// It claims a queued job, prepares the approved context and image, and reports
// the implementation handoff. Publishing and verification run separately.

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROMPT_VERSION = "image-implementation-v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{40}$/;
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const MAX_INPUT_BYTES = 2 * 1024 * 1024;

// Return a required environment value.
function required(env, name) {
  if (!env[name]) throw new Error(`Missing ${name}.`);
  return env[name];
}

// Validate the backend and job settings.
export function workerContext(env = process.env) {
  const url = new URL(required(env, "TECHNICAL_JOBS_BACKEND_URL"));
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new Error(
      "TECHNICAL_JOBS_BACKEND_URL must be a public HTTPS origin.",
    );
  }
  const jobId = required(env, "TECHNICAL_JOB_ID");
  if (!UUID.test(jobId)) throw new Error("Invalid technical job ID.");
  return {
    backend: url.origin,
    jobId,
    directory: join(required(env, "RUNNER_TEMP"), "technical-design-job"),
  };
}

// Read and parse a size-limited JSON response.
async function responseJson(response, limit) {
  if (!response.ok)
    throw new Error(`Worker request failed (HTTP ${response.status}).`);
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Worker received an empty response.");
  const chunks = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("Worker response exceeds its size limit.");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Request a GitHub OIDC token for the backend.
async function identityToken(context, env, request) {
  const oidcUrl = new URL(required(env, "ACTIONS_ID_TOKEN_REQUEST_URL"));
  oidcUrl.searchParams.set(
    "audience",
    `${context.backend}/technical-design-jobs`,
  );
  const result = await responseJson(
    await request(oidcUrl, {
      redirect: "error",
      headers: {
        Authorization: `Bearer ${required(env, "ACTIONS_ID_TOKEN_REQUEST_TOKEN")}`,
      },
    }),
    32 * 1024,
  );
  if (typeof result.value !== "string" || !result.value)
    throw new Error("GitHub did not issue an identity token.");
  return result.value;
}

// Send an authenticated request to the job backend.
async function backendPost(context, suffix, body, env, request) {
  const token = await identityToken(context, env, request);
  return responseJson(
    await request(
      `${context.backend}/api/agent/technical-jobs/${context.jobId}/${suffix}`,
      {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
    ),
    MAX_INPUT_BYTES,
  );
}

// Check that the backend returned a valid job claim.
export function validateClaim(result, jobId) {
  if (result?.claimed !== true) {
    if (result?.claimed === false) return false;
    throw new Error("Invalid job claim response.");
  }
  if (
    result.job?.id !== jobId ||
    !SHA.test(result.job.repository_sha) ||
    result.job.prompt_version !== PROMPT_VERSION ||
    !MODEL.test(result.job.model) ||
    (result.job.preview_job_id && (
      !UUID.test(result.job.preview_job_id) ||
      !Number.isSafeInteger(result.previewPrNumber) || result.previewPrNumber < 1 ||
      typeof result.job.feedback !== "string" || !result.job.feedback.trim() || result.job.feedback.length > 8000
    )) ||
    !result.designRequest ||
    typeof result.designRequest !== "object" ||
    Array.isArray(result.designRequest)
  ) {
    throw new Error("Invalid technical job input.");
  }
  return true;
}

// directly called via github action
// Claim a job and save its validated input.
export async function claimJob(env = process.env, request = fetch) {
  const context = workerContext(env);
  // A workflow rerun is not a second generation attempt.
  if (env.GITHUB_RUN_ATTEMPT !== "1") {
    await appendFile(required(env, "GITHUB_OUTPUT"), "claimed=false\n");
    return;
  }
  const result = await backendPost(context, "claim", undefined, env, request);
  const claimed = validateClaim(result, context.jobId);
  if (claimed) {
    await mkdir(context.directory, { recursive: true });
    await writeFile(
      join(context.directory, "input.json"),
      JSON.stringify(result),
      { mode: 0o600 },
    );
    await appendFile(
      required(env, "GITHUB_OUTPUT"),
      `claimed=true\nrepository_sha=${result.job.repository_sha}\nmodel=${result.job.model}\npreview_pr_number=${result.previewPrNumber ?? ""}\n`,
    );
  } else {
    await appendFile(required(env, "GITHUB_OUTPUT"), "claimed=false\n");
  }
}

// Prepare immutable approved context and image before any model process starts.
export async function prepareContext(env = process.env) {
  if (env.GITHUB_RUN_ATTEMPT !== "1") throw new Error("Only the first workflow attempt may prepare context.");
  const context = workerContext(env);
  const { loadContext, prepareImage } = await import("./design-context.mjs");
  const input = await loadContext(context.directory, env.DESIGN_ID);
  if (!validateClaim(input, context.jobId)) throw new Error("Job was not claimed.");
  await prepareImage(context.directory, input);
}

export async function authorizeBudget(env = process.env, request = fetch) {
  const context = workerContext(env);
  const { token } = await backendPost(context, "budget", { action: "authorize" }, env, request);
  if (typeof token !== "string" || !/^[A-Za-z0-9_.-]+$/.test(token)) throw new Error("Invalid spending authorization.");
  console.log(`::add-mask::${token}`);
  await appendFile(required(env, "GITHUB_OUTPUT"), `token=${token}\n`);
}

export async function completeBudget(env = process.env, request = fetch) {
  await backendPost(workerContext(env), "budget", { action: "complete" }, env, request);
}

export async function verificationAction(action, env = process.env, request = fetch) {
  const result = await backendPost(workerContext(env), "verification-budget", {
    action, head: required(env, "EXPECTED_SHA"),
    contextRunId: required(env, "CONTEXT_RUN_ID"), prNumber: Number(required(env, "PR_NUMBER")),
  }, env, request);
  if (action === "authorize") {
    if (typeof result.token !== "string" || !/^[A-Za-z0-9_-]+$/.test(result.token) || !MODEL.test(result.model)) throw new Error("Invalid verification authorization.");
    console.log(`::add-mask::${result.token}`);
    await appendFile(required(env, "GITHUB_OUTPUT"), `token=${result.token}\nmodel=${result.model}\n`);
  }
}

export async function recordPublication({ prNumber, head }, env = process.env, request = fetch) {
  await backendPost(workerContext(env), "result", { status: "published", prNumber, head }, env, request);
}

export async function reportFeedbackScope(env = process.env, request = fetch) {
  const context = workerContext(env);
  let scope = "unavailable";
  if (env.SCOPE_CHECK_RESULT === "success") {
    const decision = await readFile(join(context.directory, "feedback-scope.json"), "utf8").catch(() => "");
    try {
      const verdict = JSON.parse(decision).scope;
      if (["in_scope", "out_of_scope", "unclear"].includes(verdict)) scope = verdict;
    } catch {
      // An unreadable or missing decision requires developer review.
    }
  }
  await backendPost(context, "result", { status: "feedback_scope", scope }, env, request);
  await appendFile(required(env, "GITHUB_OUTPUT"), `in_scope=${scope === "in_scope"}\n`);
}

// Completion remains an implementation handoff outcome.
export async function reportResult(env = process.env, request = fetch) {
  const context = workerContext(env);
  await backendPost(context, "result", {
    status: env.TECHNICAL_IMPLEMENTATION_RESULT === "success" ? "completed" : "failed",
  }, env, request);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const commands = {
    claim: claimJob,
    prepare: prepareContext,
    result: reportResult,
    "feedback-scope": reportFeedbackScope,
    authorize: authorizeBudget,
    complete: completeBudget,
    "verification-authorize": () => verificationAction("authorize"),
    "verification-complete": () => verificationAction("complete"),
    "review-dispatch": () => backendPost(workerContext(process.env), "budget", { action: "dispatch" }, process.env, fetch),
  };
  const command = commands[process.argv[2]];
  if (!command) throw new Error("Expected claim, prepare, or result.");
  try {
    await command();
  } catch {
    // Never print backend response bodies, JWTs, approved input, or model output.
    console.error(
      "Technical planning worker failed. Check the backend job status and workflow step.",
    );
    process.exitCode = 1;
  }
}
