import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { parse } from "yaml";
const workflow = parse(
  readFileSync(
    new URL("../../../.github/workflows/verify-design-pr.yml", import.meta.url),
    "utf8",
  ),
);
const ci = parse(
  readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8"),
);
const jobs = workflow.jobs;
const needs = {
  checks: { result: "success", outputs: { passed: "true" } },
  review: { result: "success", outputs: { findings: "0" } },
};
function condition(expression, state = needs) {
  const code = expression
    .replace(/needs\.([\w-]+)\.(outputs\.\w+|result)/g, (_, name, path) =>
      JSON.stringify(
        path.split(".").reduce((value, key) => value?.[key], state[name]) ?? "",
      ),
    );
  return Function(`return (${code});`)();
}
const state = (changes) =>
  Object.fromEntries(
    Object.entries(needs).map(([key, value]) => [
      key,
      {
        ...value,
        ...changes[key],
        outputs: { ...value.outputs, ...changes[key]?.outputs },
      },
    ]),
  );

test("ordinary CI and Design verification run the same code checks without production credentials", () => {
  const ordinary = ci.jobs.test.steps.find(step => step.run?.includes("check-repository.sh"));
  const design = jobs.checks.steps.find(step => step.run?.includes("check-repository.sh"));
  assert.equal(ordinary.run, "bash scripts/check-repository.sh");
  assert.equal(design.run, "bash ../control/scripts/check-repository.sh");
  assert.equal(design["working-directory"], "source");
  assert.equal(jobs.checks.environment, undefined);
  assert.equal(jobs.checks.permissions["id-token"], undefined);
  assert.ok(ci.jobs.rls.steps.some(step => step.run === "bash scripts/check-database.sh"));
  assert.ok(jobs.checks.steps.some(step => step.run === "bash ../control/scripts/check-database.sh"));
  assert.match(jobs.checks.outputs.passed, /steps\.database\.outcome/);
  assert.match(jobs.checks.if, /github\.run_attempt == 1 && github\.actor == 'github-actions\[bot\]'/);
});

test("verification hands off after failed checks or blocking findings", () => {
  const status = jobs["verification-status"];
  const eligible = status.steps.find(step => step.id === "control").if;
  assert.equal(condition(eligible), true);
  for (const changes of [
    { checks: { outputs: { passed: "false" } } },
    { review: { outputs: { findings: "1" } } },
    { review: { result: "failure" } },
  ]) {
    assert.equal(condition(eligible, state(changes)), false);
  }
  assert.equal(jobs.repair, undefined);
  assert.equal(jobs["publish-repair"], undefined);
  assert.equal(jobs["inspection-link"], undefined);
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
});

test("bot verification is allowed and generated code stays inside an isolated container", () => {
  assert.deepEqual(jobs.review.permissions, {
    contents: "read",
    actions: "read",
    "id-token": "write",
  });
  const action = jobs.review.steps.find(step => step.uses?.startsWith("openai/"));
  assert.equal(action.with["allow-bot-users"], "github-actions[bot]");
  assert.equal(action.with.sandbox, "read-only");
  const build = jobs.review.steps.find(
    (step) => step.name === "Build fixture app inside an isolated container",
  ).run;
  const start = jobs.review.steps.find(
    (step) => step.name === "Start isolated fixture app",
  ).run;
  assert.match(
    build,
    /docker build --file control\/scripts\/design-browser.Dockerfile/,
  );
  assert.match(
    start,
    /--internal -o com\.docker\.network\.bridge\.gateway_mode_ipv4=isolated/,
  );
  assert.match(
    start,
    /--read-only --cap-drop ALL --security-opt no-new-privileges/,
  );
  assert.equal(/--volume|--mount|--env-file/.test(start), false);
  assert.equal(
    jobs.review.steps.some(
      (step) =>
        step["working-directory"] === "source" && /npm/.test(step.run || ""),
    ),
    false,
  );

});

test("review uses scoped budget transport", () => {
  const action = jobs.review.steps.find(step => step.uses?.startsWith("openai/"));
  assert.equal(action.with["codex-version"], "0.169.0");
  assert.equal(action.with["openai-api-key"], "${{ steps.budget.outputs.token }}");
  assert.match(action.with["responses-api-endpoint"], /verification-responses$/);
  assert.doesNotMatch(action.with["codex-args"], /features\.|agents\./);
  assert.ok(jobs.review.steps.some(step => step.run?.includes("verification-complete")));
});

test("verification links the review run from the exact reviewed SHA", t => {
  const step = jobs["verification-status"].steps.find(step => step.id === "status");
  assert.match(step.env.HEAD_SHA, /outputs\.head_sha/);
  const dir = mkdtempSync(join(tmpdir(), "verification-status-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "args");
  writeFileSync(join(dir, "gh"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$TEST_ARGS"\n');
  chmodSync(join(dir, "gh"), 0o755);
  const head = "a".repeat(40);
  for (const verdict of ["success", "failure", "skipped"]) {
    const result = spawnSync("bash", ["-e", "-c", step.run], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        TEST_ARGS: output,
        HEAD_SHA: head,
        READY_RESULT: verdict,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_RUN_ID: "123",
      },
    });
    assert.equal(result.status, verdict === "success" ? 0 : 1, result.stderr);
    const args = readFileSync(output, "utf8");
    assert.ok(args.includes(`statuses/${head}`));
    assert.ok(args.includes(`state=${verdict === "success" ? "success" : "failure"}`));
    assert.ok(args.includes("target_url=https://github.com/owner/repo/actions/runs/123"));
  }
});
