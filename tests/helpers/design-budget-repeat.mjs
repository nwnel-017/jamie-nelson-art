#!/usr/bin/env node
// All children inherit the production Action's sandbox and credential restrictions.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] !== 'exec') {
  const child = spawnSync(process.env.BUDGET_REAL_CODEX, args, { stdio: 'inherit' });
  process.exit(child.status ?? 2);
}
const input = readFileSync(0);
const exits = [];
for (const [phase, expected] of [['baseline', 0], ['stop', 1], ['retry', 1]]) {
  const child = spawnSync(process.env.BUDGET_REAL_CODEX, args, { input, stdio: ['pipe', 'inherit', 'inherit'], timeout: 90000 });
  assert.ifError(child.error);
  assert.equal(child.status, expected, `${phase} CLI exit`);
  exits.push({ phase, code: child.status });
  console.log(`BUDGET_CLI_EXIT ${phase} ${child.status}`);
}
writeFileSync(`${process.env.RUNNER_TEMP}/cli-exits.json`, JSON.stringify(exits));
process.exit(1);
