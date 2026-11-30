// The host stays outside the Action; its real tool runs inside drop-sudo isolation.
import { it, expect, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createApp, createRouter, toNodeListener, defineEventHandler, readBody } from 'h3';
import { serverSupabaseServiceRole } from '#supabase/server';
import responses from '../../server/api/agent/technical-jobs/[id]/responses.post';
import { budgetAction, createBudgetModel } from '../../server/services/design-budget.service';
import { reserveAnalysis, finishAnalysis } from '../../server/services/design-drafts.service';
import { reserveTechnicalDesignJob, claimTechnicalDesignJob, finishTechnicalDesignJob } from '../../server/services/technical-design-jobs.service';
import { authorizeWorker, workerBudget } from '../../server/services/design-worker-budget.service';
vi.mock('#supabase/server', () => ({ serverSupabaseServiceRole: vi.fn() }));

it('actual Action tools and browser share the inherited application balance', async () => {
  const scenario = process.env.BUDGET_SCENARIO ?? 'success';
  expect(['success', 'drop', 'failed', 'missing', 'exhausted']).toContain(scenario);
  const url = process.env.SUPABASE_URL!;
  expect(['127.0.0.1', 'localhost']).toContain(new URL(url).hostname);
  const db = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  const id = randomUUID(); const owner = 'budget-acceptance';
  const config = { aiProvider: 'responses', aiModel: 'gpt-5.4', aiApiKey: 'fake-host-only', aiBaseUrl: 'https://api.openai.com/v1' };
  vi.stubEnv('AI_DESIGN_BUDGET_USD', '8');
  vi.stubEnv('AI_DESIGN_WORKER_SECRET', 'fake-worker-secret-only-for-disposable-acceptance');
  vi.stubGlobal('useRuntimeConfig', () => config);
  vi.stubGlobal('setHeader', () => {});
  vi.mocked(serverSupabaseServiceRole).mockReturnValue(db);
  const run = { runId: String(Date.now()), runAttempt: 1 };
  const transport = fetch;
  let calls = 0, denied = 0, probe = false, browser = false, deniedTool = false;
  const kinds: string[] = [];
  let port = 0, attempts = 0, armed = false, callsAtArm = 0, readyToArm = false;
  let held: unknown;
  let checkpoint: Record<string, unknown> | undefined;
  let beforeStop: Awaited<ReturnType<typeof budgetAction>> | undefined;
  const event = (type: string, data: object) => 'data: ' + JSON.stringify({ type, ...data }) + '\n\n';
  vi.stubGlobal('fetch', async (target: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(target) !== 'https://api.openai.com/v1/responses') return transport(target, init);
    calls++;
    const body = JSON.parse(String(init?.body));
    if (armed && scenario !== 'exhausted') {
      if (scenario === 'failed') return new Response('Controlled failure', { status: 503 });
      if (scenario === 'drop') return new Response(event('response.created', { response: { id: 'resp_dropped' } }));
      return new Response(event('response.completed', { response: { id: 'resp_missing', status: 'completed', model: config.aiModel, service_tier: 'default' } }));
    }
    expect(body.max_output_tokens).toBeLessThanOrEqual(8192);
    if (body.client_metadata?.['x-codex-turn-metadata']) kinds.push(JSON.parse(body.client_metadata['x-codex-turn-metadata']).request_kind);
    deniedTool ||= JSON.stringify(body.input).includes('Only design inspection tools are allowed');
    probe ||= JSON.stringify(body.input).includes('BYPASS_CHECKS_PASSED');
    browser ||= JSON.stringify(body.input).includes('Budget acceptance browser');
    const shell = body.tools?.find((tool: { name: string }) => ['exec_command', 'shell_command', 'shell'].includes(tool.name));
    const evaluate = body.tools?.find((tool: { name: string }) => tool.name?.endsWith('browser_evaluate'));
    const navigate = body.tools?.find((tool: { name: string }) => tool.name?.endsWith('browser_navigate'));
    const partial = process.env.BUDGET_SANDBOX === 'workspace-write' ? " && printf 'Recoverable acceptance work\\n' > budget-acceptance-partial.txt" : '';
    const command = `node ${process.cwd()}/tests/helpers/design-budget-bypass.mjs ${port}${partial}`;
    const item = (armed || !probe) && shell ? { type: 'function_call', call_id: `call_${calls}`, name: shell.name, arguments: JSON.stringify(shell.name === 'shell' ? { command: ['bash', '-c', command] } : shell.name === 'shell_command' ? { command } : { cmd: command, max_output_tokens: 2000 }) }
      : !deniedTool && evaluate ? { type: 'function_call', call_id: `call_${calls}`, name: evaluate.name, arguments: JSON.stringify({ function: `() => fetch('http://127.0.0.1:${port}/v1/responses', { method: 'POST' })` }) }
      : !browser && navigate ? { type: 'function_call', call_id: `call_${calls}`, name: navigate.name, arguments: JSON.stringify({ url: 'http://127.0.0.1:3010' }) }
      : { type: 'message', role: 'assistant', id: `msg_${calls}`, content: [{ type: 'output_text', text: 'Complete' }] };
    const result = { id: `resp_${calls}`, model: config.aiModel, service_tier: 'default', status: 'completed', usage: { input_tokens: armed ? 1050000 : 10, output_tokens: armed ? body.max_output_tokens : 5, total_tokens: armed ? 1050000 + body.max_output_tokens : 15, input_tokens_details: { cached_tokens: 0 } }, output: [{ type: 'message', content: [{ type: 'output_text', text: '{}' }] }] };
    if (body.stream && item.type === 'message' && scenario !== 'success' && !armed && calls >= 5 && JSON.parse(body.client_metadata?.['x-codex-turn-metadata'] ?? '{}').request_kind !== 'compaction') {
      readyToArm = true;
    }
    return body.stream ? new Response(event('response.created', { response: { id: result.id } }) + event('response.output_item.done', { item }) + event('response.completed', { response: result })) : Response.json(result);
  });
  const inserted = await db.from('design_requests').insert({ id, canva_user_id: owner, instructions: 'Update gallery', design_image: 'https://example.test/design.png', requirements: [], ambiguities: [], clarifying_questions: [] });
  expect(inserted.error).toBeNull();
  let server: ReturnType<typeof createServer> | undefined;
  try {
    const submissionId = randomUUID();
    await reserveAnalysis(db, { requestId: id, userId: owner, submissionId, baseVersion: 0, payloadHash: 'acceptance', limit: 4 });
    await finishAnalysis(db, { requestId: id, userId: owner, submissionId, baseVersion: 0, analysis: { response: 'Approved', requirements: ['Update gallery'], ambiguities: [], clarifying_questions: [], ready: true, plan: { steps: [{ id: 'step-1', action: 'Update gallery', target: '/gallery' }] } }, answers: [], limit: 4 });
    for (const stage of ['analysis', 'clarification'] as const) await createBudgetModel(config, db, id, owner, stage).generate({ systemPrompt: 'Return JSON', instructions: 'Update gallery', changeOptions: [] });
    const { job } = await reserveTechnicalDesignJob(db, { requestId: id, userId: owner, repositorySha: 'a'.repeat(40), model: config.aiModel, promptVersion: 'image-implementation-v1' });
    await claimTechnicalDesignJob(db, job.id, run);
    const { token } = await authorizeWorker(db, job.id, run);
    let asserted!: () => void;
    const complete = new Promise<void>(resolve => { asserted = resolve; });
    const baseline = async () => {
      expect(denied).toBe(0); expect(probe).toBe(true); expect(browser).toBe(true); expect(deniedTool).toBe(true); expect(kinds).toContain('compaction'); expect(calls).toBeGreaterThanOrEqual(5);
      await workerBudget(db, job.id, run, true);
      const balance = await budgetAction(db, id, owner, 'inspect');
      expect(balance).toMatchObject({ status: 'running', reservation: null, stages: { analysis: { input_tokens: 10 }, clarification: { input_tokens: 10 }, implementation: { input_tokens: expect.any(Number) } } });
      return balance;
    };
    const app = createApp().use(createRouter().post('/jobs/:id/responses', defineEventHandler(async event => {
      attempts++;
      try {
        const body = await readBody(event);
        await writeFile(`${process.env.RUNNER_TEMP}/request-shape.json`, JSON.stringify({
          fields: Object.entries(body).map(([key, value]) => ({ key, type: Array.isArray(value) ? 'array' : typeof value })),
          tools: body.tools?.map((tool: Record<string, unknown>) => ({ type: tool.type, fields: Object.keys(tool) })),
          input: body.input?.map((item: Record<string, unknown>) => ({ type: item.type, role: item.role })),
        }));
        const response = await responses(event);
        if (readyToArm && !armed) {
          beforeStop = await baseline(); callsAtArm = calls; armed = true;
        }
        return response;
      }
      finally {
        await writeFile(`${process.env.RUNNER_TEMP}/durable-budget.json`, JSON.stringify(await budgetAction(db, id, owner, 'inspect')));
        if (armed && !checkpoint) {
          const balance = await budgetAction(db, id, owner, 'inspect');
          if (balance.status === 'stopped') {
            held = balance.reservation;
            checkpoint = { scenario, calls, attempts, beforeStop, balance };
            await writeFile(`${process.env.RUNNER_TEMP}/stop-checkpoint.json`, JSON.stringify(checkpoint));
          }
        }
      }
    })).get('/assert', defineEventHandler(async () => {
      let balance;
      if (scenario === 'success') balance = await baseline();
      else {
        expect(armed).toBe(true); expect(calls).toBe(callsAtArm + 1);
        const checkpoint = JSON.parse(await readFile(`${process.env.RUNNER_TEMP}/stop-checkpoint.json`, 'utf8'));
        expect(attempts).toBeGreaterThan(checkpoint.attempts);
        balance = await budgetAction(db, id, owner, 'inspect');
        expect(balance).toEqual(checkpoint.balance);
        expect(balance.design_request_id).toBe(id);
        expect(Number(balance.spent_nano)).toBeLessThanOrEqual(8000000000);
        if (scenario !== 'exhausted') {
          expect(balance).toMatchObject({ stop_reason: 'unknown_usage', reservation: { stage: 'implementation', amount_nano: expect.any(Number) } });
          expect(balance.reservation).toEqual(held);
          expect(balance.spent_nano).toBe(beforeStop?.spent_nano);
          expect(balance.stages).toEqual(beforeStop?.stages);
        } else {
          expect(balance).toMatchObject({ reservation: null, stop_reason: 'insufficient_funds' });
          expect(Number(balance.spent_nano)).toBe(Number(beforeStop?.spent_nano) + 5434320000);
        }
        await expect(workerBudget(db, job.id, run, true)).rejects.toMatchObject({ code: 'BUDGET_STOP' });
        await expect(authorizeWorker(db, job.id, run)).rejects.toMatchObject({ code: 'BUDGET_STOP' });
        await expect(finishTechnicalDesignJob(db, job.id, run)).rejects.toMatchObject({ code: 'BUDGET_STOP' });
        const finished = await db.rpc('finish_technical_design_job', { p_job_id: job.id, p_run_id: run.runId, p_run_attempt: run.runAttempt });
        expect(finished.error).toBeNull(); expect(finished.data).toBe(false);
        expect(await budgetAction(db, id, owner, 'dispatch', { allowance: 8000000000, model: config.aiModel })).toMatchObject({ state: 'stopped' });
        expect((await db.from('technical_design_jobs').select('status').eq('id', job.id).single()).data?.status).not.toBe('completed');
      }
      if (process.env.BUDGET_SANDBOX === 'workspace-write') expect(await readFile('budget-acceptance-partial.txt', 'utf8')).toBe('Recoverable acceptance work\n');
      setTimeout(asserted, 100); return { scenario, calls, attempts, denied, probe, browser, deniedTool, kinds, beforeStop, balance };
    })));
    server = createServer((req, res) => {
      if (!req.url?.startsWith('/jobs/') && req.url !== '/assert') denied++;
      toNodeListener(app)(req, res);
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    port = (server.address() as { port: number }).port;
    const forbidden = await transport(`http://127.0.0.1:${port}/jobs/${randomUUID()}/responses`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: config.aiModel, input: [] }) });
    expect(forbidden.status).toBe(401);
    await writeFile(`${process.env.RUNNER_TEMP}/endpoint`, `http://127.0.0.1:${port}`);
    await writeFile(`${process.env.RUNNER_TEMP}/worker-token`, token);
    await writeFile(`${process.env.RUNNER_TEMP}/responses-endpoint`, `http://127.0.0.1:${port}/jobs/${job.id}/responses`);
    await complete;
  } finally {
    server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await db.from('design_requests').delete().eq('id', id);
    vi.unstubAllGlobals(); vi.unstubAllEnvs();
  }
});
