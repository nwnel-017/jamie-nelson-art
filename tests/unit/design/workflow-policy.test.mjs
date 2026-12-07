import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const ci = parse(
  readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8"),
);

test("design dispatch uses the existing CI checks on the published commit", () => {
  assert.equal(ci.on.workflow_dispatch.inputs.ref.required, true);
  assert.match(ci.jobs["migration-check"].if, /github\.event_name == 'pull_request'/);
  assert.match(ci.jobs["migration-check"].if, /!startsWith\(github\.event\.pull_request\.head\.ref, 'agent\/design-'\)/);
  for (const job of [ci.jobs.test, ci.jobs.rls]) {
    assert.match(job.if, /github\.actor == 'github-actions\[bot\]'/);
    assert.equal(job.steps[0].with.ref, "${{ inputs.ref }}");
  }
});
