import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createResultEmail, sendSavedResultEmail } from "./send-design-ready-email.mjs";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

async function emailClient(env, jobId, request) {
  const backend = new URL(env.TECHNICAL_JOBS_BACKEND_URL);
  if (backend.protocol !== "https:" || backend.href !== `${backend.origin}/`)
    throw new Error("Invalid email state backend.");

  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set("audience", `${backend.origin}/design-result-email`);
  const credentials = await request(url, {
    headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!credentials.ok) throw new Error("Could not authenticate email state request.");
  const { value: token } = await credentials.json();
  if (typeof token !== "string" || !token) throw new Error("Missing notification identity.");

  return async (action, email) => {
    const response = await request(`${backend.origin}/api/agent/technical-jobs/${jobId}/email`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...(email ? { email } : {}) }),
    });
    if (!response.ok)
      throw new Error(`Could not update result email state (HTTP ${response.status}).`);
    return response.json();
  };
}

async function passedVerification(repository, head, runId, token, request) {
  const response = await request(`https://api.github.com/repos/${repository}/commits/${head}/statuses`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok)
    throw new Error(`Could not read design verification status (HTTP ${response.status}).`);
  const statuses = await response.json();
  if (!Array.isArray(statuses)) throw new Error("Invalid verification status response.");
  const verdict = statuses.find((status) => status.context === "design-verification");
  return verdict?.state === "success" &&
    verdict.target_url === `https://github.com/${repository}/actions/runs/${runId}`;
}

export async function notifyDesignResult(run, env = process.env, request = fetch, wait) {
  const implementation = run.path === ".github/workflows/implement-design.yml";
  const verification = run.path === ".github/workflows/verify-design-pr.yml";
  if (
    (!implementation && !verification) ||
    run.event !== "workflow_dispatch" ||
    run.status !== "completed" ||
    run.run_attempt !== 1 ||
    run.head_branch !== (env.DESIGN_WORKFLOW_REF || "master")
  ) return null;

  const identity = run.display_title?.match(new RegExp(implementation
    ? `^Technical design job (${uuid})$`
    : `^Verify design PR #([1-9][0-9]*) job (${uuid})$`, "i"));
  if (!identity) return null;
  const repository = env.GITHUB_REPOSITORY;
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repository) || !Number.isSafeInteger(run.id) || run.id <= 0)
    throw new Error("Invalid workflow identity.");

  const jobId = identity.at(-1);
  const emailState = await emailClient(env, jobId, request);
  let state = await emailState("read");
  if (state.email_sent_at || (state.feedback_scope && state.feedback_scope !== "in_scope")) return null;
  if (implementation && state.github_run_id && state.github_run_id !== String(run.id)) return null;

  const number = state.published_pr_number;
  const hasPullRequest = Number.isSafeInteger(number) && number > 0 &&
    /^[0-9a-f]{40}$/.test(state.published_head_sha);
  const mailEnv = {
    ...env,
    DESIGN_JOB_ID: jobId,
    DESIGN_PR_NUMBER: hasPullRequest ? String(number) : undefined,
    DESIGN_PR_URL: hasPullRequest ? `https://github.com/${repository}/pull/${number}` : undefined,
  };
  if (!state.result_email) {
    if (implementation && run.conclusion === "success" && state.status !== "failed") return null;
    if (verification && (!hasPullRequest || String(number) !== identity[1])) return null;
    const ready = verification && run.conclusion === "success" &&
      await passedVerification(repository, state.published_head_sha, run.id, env.GH_TOKEN, request);
    state = await emailState("save", createResultEmail(ready ? "ready" : "failure", mailEnv));
  }
  if (state.email_sent_at) return null;
  const result = await sendSavedResultEmail(state.result_email, mailEnv, request, wait);
  await emailState("sent");
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  console.log(await notifyDesignResult(event.workflow_run));
}
