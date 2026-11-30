// Copy the pinned production Action, changing only its expected exit assertion.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { parse, stringify } from 'yaml';
const dir = process.argv[2];
await mkdir(`${dir}/dist`, { recursive: true });
await writeFile(`${dir}/package.json`, JSON.stringify({ type: 'commonjs' }));
const base = 'https://raw.githubusercontent.com/openai/codex-action/bdf19a4a223ec2549a3e2274a0cf61556bc07675';
for (const file of ['action.yml', 'dist/main.js']) {
  const response = await fetch(`${base}/${file}`);
  assert.equal(response.status, 200);
  await writeFile(`${dir}/${file}`, await response.text());
}
const action = parse(await readFile(`${dir}/action.yml`, 'utf8'));
const run = action.runs.steps.find(step => step.id === 'run_codex');
assert.ok(run.run.startsWith('exec env '));
run.run = `set +e\n${run.run.replace(/^exec /, '')}\ncode=$?\nset -e\necho "$code" > "$RUNNER_TEMP/action.exit"\ntest "$code" = 1\n`;
// The same protected launcher encloses all three real CLI processes.
action.runs.steps.splice(action.runs.steps.indexOf(run), 0, {
  name: 'Select acceptance CLI repeater', shell: 'bash',
  run: 'mkdir -p "$RUNNER_TEMP/repeat-bin"\ncp "$GITHUB_WORKSPACE/tests/helpers/design-budget-repeat.mjs" "$RUNNER_TEMP/repeat-bin/codex"\nchmod +x "$RUNNER_TEMP/repeat-bin/codex"\necho "BUDGET_REAL_CODEX=$(command -v codex)" >> "$GITHUB_ENV"\necho "$RUNNER_TEMP/repeat-bin" >> "$GITHUB_PATH"',
});
await writeFile(`${dir}/action.yml`, stringify(action));
