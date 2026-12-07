import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
test("Design PRs run ordinary CI on the PR commit without production credentials", () => {
  assert.equal(jobs.ci.uses, "./.github/workflows/ci.yml");
  assert.equal(jobs.ci.with.ref, "${{ needs.pr.outputs.head_sha }}");
  assert.equal(jobs.ci.secrets, undefined);
  assert.deepEqual(Object.keys(jobs), ["pr", "ci"]);
  assert.match(jobs.pr.if, /github\.run_attempt == 1 && github\.actor == 'github-actions\[bot\]'/);
  assert.match(ci.jobs["migration-check"].if, /github\.event_name == 'pull_request'/);
  assert.match(ci.jobs["migration-check"].if, /!startsWith\(github\.event\.pull_request\.head\.ref, 'agent\/design-'\)/);
  for (const job of [ci.jobs.test, ci.jobs.rls]) assert.equal(job.steps[0].with.ref, "${{ inputs.ref }}");
});
