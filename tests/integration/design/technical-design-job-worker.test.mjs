import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import {
  claimJob,
  reportResult,
  reportFeedbackScope,
  validateClaim,
} from "../../../scripts/technical-design-job-worker.mjs";

const id = "12345678-1234-4234-8234-123456789abc";
const input = {
  claimed: true,
  job: {
    id,
    repository_sha: "a".repeat(40),
    prompt_version: "image-implementation-v1",
    model: "test-model",
  },
  designRequest: {},
};
async function environment(t) {
  const dir = await mkdtemp(join(tmpdir(), "design-worker-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return {
    RUNNER_TEMP: dir,
    TECHNICAL_JOB_ID: id,
    TECHNICAL_JOBS_BACKEND_URL: "https://portfolio.example",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_OUTPUT: join(dir, "output"),
    ACTIONS_ID_TOKEN_REQUEST_URL:
      "https://token.actions.githubusercontent.com/identity",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
  };
}
function transport(result) {
  const calls = [];
  return {
    calls,
    request: async (url, options) => {
      calls.push({ url: String(url), options });
      return new Response(
        JSON.stringify(calls.length % 2 ? { value: "identity-token" } : result),
      );
    },
  };
}
test("direct implementation keeps publishing and backend credentials outside the model job", () => {
  const jobs = parse(
    readFileSync(".github/workflows/implement-design.yml", "utf8"),
  ).jobs;
  assert.equal(jobs.plan, undefined);
  assert.deepEqual(jobs.implement.permissions, { contents: "read", "id-token": "write" });
  assert.deepEqual(jobs.report.permissions, {
    contents: "read",
    "id-token": "write",
    actions: "write",
  });
  assert.match(
    jobs.implement.steps.find((s) => s.uses?.startsWith("openai/")).with[
      "codex-args"
    ],
    /--image/,
  );
  assert.deepEqual(jobs.publish.needs, ["claim", "implement"]);
  for (const job of [jobs.implement, jobs.publish]) {
    assert.equal(job.steps.find((step) => step.name === "Check out selected execution base").with.ref,
      "${{ needs.claim.outputs.repository_sha }}");
  }
  assert.deepEqual(jobs.report.needs, ["claim", "scope", "implement", "publish"]);
});
test("claim authenticates with dedicated audience and saves exactly the approved snapshot", async (t) => {
  const env = await environment(t);
  const io = transport(input);
  await claimJob(env, io.request);
  assert.match(
    io.calls[0].url,
    /audience=https%3A%2F%2Fportfolio.example%2Ftechnical-design-jobs/,
  );
  assert.equal(io.calls[1].options.body, undefined);
  assert.deepEqual(
    JSON.parse(
      await readFile(join(env.RUNNER_TEMP, "technical-design-job/input.json")),
    ),
    input,
  );
});
test("reruns do not claim again and invalid claims cannot unlock implementation", async (t) => {
  const env = await environment(t);
  await claimJob({ ...env, GITHUB_RUN_ATTEMPT: "2" }, () => {
    throw new Error("must not request");
  });
  assert.equal(await readFile(env.GITHUB_OUTPUT, "utf8"), "claimed=false\n");
  assert.throws(() =>
    validateClaim(
      { ...input, job: { ...input.job, prompt_version: "old" } },
      id,
    ),
  );
  assert.equal(validateClaim({ claimed: false }, id), false);
});
test("result reports implementation handoff without generated technical output", async (t) => {
  const env = await environment(t);
  for (const outcome of ["success", "failure"]) {
    const io = transport({ success: true });
    await reportResult(
      { ...env, TECHNICAL_IMPLEMENTATION_RESULT: outcome },
      io.request,
    );
    assert.deepEqual(JSON.parse(io.calls[1].options.body), {
      status: outcome === "success" ? "completed" : "failed",
    });
  }
});

test("the implementation model receives no production database credentials or worker identity", () => {
  const workflow = parse(
    readFileSync(".github/workflows/implement-design.yml", "utf8"),
  );
  const job = workflow.jobs.implement;
  assert.equal(
    job.environment,
    undefined,
    "Model job must not load production environment secrets",
  );
  assert.deepEqual(job.permissions, { contents: "read", "id-token": "write" });
  const secrets = [
    ...JSON.stringify({ env: workflow.env, job }).matchAll(
      /secrets\.([A-Z_]+)/g,
    ),
  ].map((match) => match[1]);
  assert.deepEqual(
    secrets,
    [],
    "Provider credentials stay outside the model job",
  );
  const agent = job.steps.find((step) => step.uses?.startsWith("openai/"));
  assert.equal(agent.with.sandbox, "workspace-write");
  assert.equal(agent.with["safety-strategy"], "drop-sudo");
  for (const checkout of job.steps.filter((step) =>
    step.uses?.startsWith("actions/checkout"),
  )) {
    assert.equal(checkout.with["persist-credentials"], false);
  }
});

test("scope verdicts are recorded before the workflow can start editing", async (t) => {
  const env = await environment(t);
  const dir = join(env.RUNNER_TEMP, "technical-design-job");
  await mkdir(dir);
  const output = join(dir, "feedback-scope.json");
  const workflow = parse(readFileSync(".github/workflows/implement-design.yml", "utf8"));
  const gate = workflow.jobs.scope.steps.find(step => step.id === "assess");
  assert.equal(gate.with.sandbox, "read-only");
  const canEdit = (isRevision, recordedScope) => {
    const condition = workflow.jobs.implement.if
      .replace("cancelled()", "false")
      .replace("needs.claim.outputs.claimed", "'true'")
      .replace("github.run_attempt", "1")
      .replace("needs.claim.outputs.preview_pr_number", isRevision ? "'17'" : "''")
      .replace("needs.scope.result", "'success'")
      .replace("needs.scope.outputs.in_scope", JSON.stringify(recordedScope));
    return Function(`return (${condition})`)();
  };
  assert.equal(canEdit(false, ""), true);
  assert.equal(canEdit(true, ""), false);

  for (const [modelOutput, scope] of [
    [JSON.stringify({ scope: "in_scope" }), "in_scope"],
    [JSON.stringify({ scope: "out_of_scope" }), "out_of_scope"],
    [JSON.stringify({ scope: "unclear" }), "unclear"],
    ["invalid output", "unavailable"],
  ]) {
    await writeFile(env.GITHUB_OUTPUT, "");
    await writeFile(output, modelOutput);
    const io = transport({ success: true });
    await reportFeedbackScope({ ...env, SCOPE_CHECK_RESULT: "success" }, io.request);
    assert.deepEqual(JSON.parse(io.calls[1].options.body), { status: "feedback_scope", scope });
    const recordedScope = (await readFile(env.GITHUB_OUTPUT, "utf8")).trim().split("=")[1];
    assert.equal(canEdit(true, recordedScope), scope === "in_scope");
  }
});
