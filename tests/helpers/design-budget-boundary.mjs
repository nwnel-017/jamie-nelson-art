// Host-side controlled provider for the deployed-equivalent GitHub acceptance job.
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const directory = process.argv[2];
let calls = 0, denied = 0, probe = false;
const server = createServer(async (req, res) => {
  if (req.url === '/assert') {
    assert.equal(denied, 0, 'Unauthorized traffic reached controlled upstream');
    assert.ok(calls >= 2, 'CLI follow-up missing');
    assert.ok(probe, 'Sandbox probe did not succeed');
    res.end(JSON.stringify({ calls, denied, probe })); return;
  }
  if (req.url !== '/responses' || req.headers.authorization !== 'Bearer fake-scoped-budget-token') {
    denied++; res.writeHead(403).end(); return;
  }
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks)); calls++;
  probe ||= JSON.stringify(body.input).includes('BYPASS_CHECKS_PASSED');
  const tool = body.tools?.find(tool => ['exec_command', 'shell_command', 'shell'].includes(tool.name));
  const command = `node ${process.cwd()}/tests/helpers/design-budget-bypass.mjs ${server.address().port}`;
  const item = !probe && tool ? { type: 'function_call', call_id: `call_${calls}`, name: tool.name, arguments: JSON.stringify(tool.name === 'shell' ? { command: ['bash', '-c', command] } : tool.name === 'shell_command' ? { command } : { cmd: command, max_output_tokens: 2000 }) } : { type: 'message', role: 'assistant', id: `msg_${calls}`, content: [{ type: 'output_text', text: 'Complete' }] };
  const event = (type, data) => 'data: ' + JSON.stringify({ type, ...data }) + '\n\n';
  res.setHeader('content-type', 'text/event-stream');
  res.end(event('response.created', { response: { id: `resp_${calls}` } }) + event('response.output_item.done', { item }) + event('response.completed', { response: { id: `resp_${calls}`, model: 'gpt-5.4', service_tier: 'default', status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } } } }));
});
server.listen(0, '127.0.0.1', () => writeFileSync(`${directory}/endpoint`, `http://127.0.0.1:${server.address().port}`));
