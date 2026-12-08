import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import {
  claimJob,
  reportResult,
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
test("the model job has no write token and publishing, reporting and email run in other jobs", () => {
  const jobs = parse(
    readFileSync(".github/workflows/implement-design.yml", "utf8"),
  ).jobs;
  assert.deepEqual(Object.keys(jobs), ["implement", "publish", "failure"]);
  assert.deepEqual(jobs.implement.permissions, { contents: "read", "id-token": "write" });
  const run = jobs.implement.steps.map((step) => step.run ?? "").join("\n");
  assert.match(run, /worker\.mjs claim/);
  assert.match(run, /invoke-model\.mjs "\$DESIGN_MODEL"/);
  assert.doesNotMatch(run, /publish-design|send-design-ready-email|worker\.mjs result/);
  assert.equal(jobs.publish.needs, "implement");
  assert.deepEqual(jobs.failure.needs, ["implement", "publish"]);
  assert.match(jobs.failure.if, /failure\(\)/);
  const failureRuns = jobs.failure.steps.map((step) => step.run ?? "").join("\n");
  assert.match(failureRuns, /worker\.mjs result/);
  assert.match(failureRuns, /send-design-ready-email\.mjs/);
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
  for (const checkout of job.steps.filter((step) =>
    step.uses?.startsWith("actions/checkout"),
  )) {
    assert.equal(checkout.with["persist-credentials"], false);
  }
});

test("a feedback revision claim hands its existing PR to publishing", async (t) => {
  const env = await environment(t);
  const revision = {
    ...input,
    previewPrNumber: 17,
    job: { ...input.job, preview_job_id: "22345678-1234-4234-8234-123456789abc", feedback: "Adjust the blue" },
  };
  await claimJob(env, transport(revision).request);
  assert.match(await readFile(env.GITHUB_OUTPUT, "utf8"), /^preview_pr_number=17$/m);
  for (const job of [{ ...revision.job, feedback: " " }, { ...revision.job, preview_job_id: "bad" }])
    assert.throws(() => validateClaim({ ...revision, job }, id));
  assert.throws(() => validateClaim({ ...revision, previewPrNumber: undefined }, id));
});
