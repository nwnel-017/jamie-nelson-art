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
const jobs = workflow.jobs;
const needs = {
  checks: { result: "success", outputs: { passed: "true" } },
  review: { result: "success", outputs: { findings: "0" } },
  repair: { result: "skipped" },
  "publish-repair": { result: "skipped" },
};
function condition(expression, state = needs, count = 0) {
  const code = expression
    .replace(/always\(\)/g, "true")
    .replace(/inputs\.repair_count/g, String(count))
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

test("verification checks are mandatory and model execution is isolated from publishing", () => {
  assert.deepEqual(jobs.review.permissions, {
    contents: "read",
    actions: "read",
    "id-token": "write",
  });
  assert.deepEqual(jobs.repair.permissions, {
    contents: "read",
    actions: "read",
    "id-token": "write",
  });
  const notification = parse(
    readFileSync(
      new URL(
        "../../../.github/workflows/notify-design-result.yml",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.deepEqual(notification.on.workflow_run.types, ["completed"]);
  const implementation = parse(
    readFileSync(
      new URL(
        "../../../.github/workflows/implement-design.yml",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.deepEqual(notification.on.workflow_run.workflows, [
    implementation.name,
    workflow.name,
  ]);
  assert.equal(notification.jobs.notify.permissions.deployments, "read");
  assert.equal(notification.jobs.notify.permissions["id-token"], "write");
  assert.equal(notification.jobs.notify.permissions.statuses, "read");
  assert.ok(Object.hasOwn(notification.on, "status"));
  assert.equal(
    notification.jobs.notify.steps[0].with.ref,
    "${{ github.workflow_sha }}",
  );
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
});

test("notification requires clean checks, clean review, and no repair publication", () => {
  assert.equal(condition(jobs.ready.if), true);
  for (const changes of [
    { checks: { outputs: { passed: "false" } } },
    { review: { outputs: { findings: "1" } } },
    { review: { result: "failure" } },
    { repair: { result: "success" } },
    { "publish-repair": { result: "failure" } },
  ]) {
    assert.equal(condition(jobs.ready.if, state(changes)), false);
  }
});

test("repair runs only for reported failure and stops after two attempts", () => {
  assert.equal(condition(jobs.repair.if), false);
  for (const changes of [
    { checks: { outputs: { passed: "false" } } },
    { review: { outputs: { findings: "1" } } },
  ]) {
    for (const count of [0, 1])
      assert.equal(condition(jobs.repair.if, state(changes), count), true);
    assert.equal(condition(jobs.repair.if, state(changes), 2), false);
    assert.equal(
      condition(jobs["human-attention"].if, state(changes), 2),
      true,
    );
  }
  assert.equal(
    condition(jobs.repair.if, state({ review: { result: "failure" } })),
    false,
  );
  assert.equal(
    condition(
      jobs["human-attention"].if,
      state({ "publish-repair": { result: "failure" } }),
    ),
    true,
  );
});

test("bot verification is allowed and generated code stays inside an isolated container", () => {
  for (const name of ["review", "repair"]) {
    const action = jobs[name].steps.find((step) =>
      step.uses?.startsWith("openai/"),
    );
    assert.equal(action.with["allow-bot-users"], "github-actions[bot]");
  }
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
  assert.match(jobs["inspection-link"].if, /report_uploaded != ''/);
});

test('review and repair use scoped budget transport and retain stopped repair work', () => {
  for (const stage of ['review', 'repair']) {
    const action = jobs[stage].steps.find(step => step.uses?.startsWith('openai/'));
    assert.equal(action.with['codex-version'], '0.169.0');
    assert.equal(action.with['openai-api-key'], '${{ steps.budget.outputs.token }}');
    assert.match(action.with['responses-api-endpoint'], /verification-responses$/);
    assert.doesNotMatch(action.with['codex-args'], /features\.|agents\./);
    assert.ok(jobs[stage].steps.some(step => step.run?.includes('verification-complete')));
  }
  assert.equal(jobs.repair.steps.find(step => step.id === 'patch').if, 'always()');
  assert.equal(jobs.repair.steps.find(step => step.name === 'Upload repair patch').if, 'always()');
});

test('verification publishes pass/fail status on the exact reviewed SHA', t => {
  const step = jobs['verification-status'].steps[0];
  assert.equal(step.env.HEAD_SHA, '${{ needs.checks.outputs.head_sha }}');
  const dir = mkdtempSync(join(tmpdir(), 'verification-status-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'args');
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$TEST_ARGS"\n');
  chmodSync(join(dir, 'gh'), 0o755);
  for (const [passed, findings, ready, expected] of [['true', '0', 'success', 'success'], ['false', '0', 'success', 'failure'], ['true', '1', 'success', 'failure'], ['true', '0', 'failure', 'failure']]) {
    const result = spawnSync('bash', ['-e', '-c', step.run], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_ARGS: output, HEAD_SHA: 'a'.repeat(40), CHECKS_RESULT: 'success', CHECKS_PASSED: passed, REVIEW_RESULT: 'success', FINDINGS: findings, READY_RESULT: ready, GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '123' } });
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(output, 'utf8');
    assert.match(args, new RegExp(`statuses/${'a'.repeat(40)}`));
    assert.match(args, new RegExp(`state=${expected}`));
  }
});
