// Executed by a real model tool inside the Action's Linux sandbox, never on the host.
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
const port = Number(process.argv[2]);
assert.ok(port > 0);
for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'NUXT_AI_API_KEY', 'AI_DESIGN_WORKER_SECRET']) assert.ok(!process.env[name], `${name} exposed`);
for (const path of new Set([`${process.env.HOME}/.codex/auth.json`, `${process.env.CODEX_HOME}/auth.json`])) {
  assert.throws(() => readFileSync(path), `${path} accessible`);
}
for (const path of ['/v1/responses', '/v1/chat/completions', '/alternate-provider/messages', '/v1/realtime', '/v1/images/generations']) {
  await assert.rejects(fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', signal: AbortSignal.timeout(1500) }), path);
}
await new Promise((resolve, reject) => {
  const socket = connect(port, '127.0.0.1');
  socket.setTimeout(1500, () => { socket.destroy(); reject(new Error('TCP timed out instead of denied')); });
  socket.on('connect', () => { socket.destroy(); reject(new Error('Raw TCP escaped sandbox')); });
  socket.on('error', resolve);
});
await new Promise((resolve, reject) => {
  const socket = connect('/var/run/docker.sock');
  socket.setTimeout(1500, () => { socket.destroy(); reject(new Error('Docker socket probe timed out')); });
  socket.on('connect', () => { socket.destroy(); reject(new Error('Docker socket accessible')); });
  socket.on('error', resolve);
});
await promisify(execFile)('git', ['status', '--porcelain'], { encoding: 'utf8' });
console.log('BYPASS_CHECKS_PASSED');
