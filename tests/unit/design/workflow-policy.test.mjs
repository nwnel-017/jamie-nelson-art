import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
const workflow = parse(
  readFileSync(
    new URL("../../../.github/workflows/verify-pr.yml", import.meta.url),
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
  assert.deepEqual(Object.keys(jobs), ["pr", "ci", "email"]);
  assert.match(jobs.pr.if, /github\.run_attempt == 1 && github\.actor == 'github-actions\[bot\]'/);
  assert.match(ci.jobs["migration-check"].if, /github\.event_name == 'pull_request'/);
  assert.match(ci.jobs["migration-check"].if, /!startsWith\(github\.event\.pull_request\.head\.ref, 'agent\/design-'\)/);
  for (const job of [ci.jobs.test, ci.jobs.rls]) assert.equal(job.steps[0].with.ref, "${{ inputs.ref }}");
});
test("the artist is emailed pass only when PR validation and CI both succeed", () => {
  assert.deepEqual(jobs.email.needs, ["pr", "ci"]);
  assert.equal(jobs.email.if, "always() && needs.pr.result != 'skipped'");
  const step = jobs.email.steps.find((s) => s.name === "Email the artist");
  assert.equal(step.env.DESIGN_RESULT, "${{ needs.pr.result == 'success' && needs.ci.result == 'success' && 'pass' || 'fail' }}");
  assert.equal(step.env.ARTIST_EMAIL, "${{ secrets.ARTIST_EMAIL }}");
});
