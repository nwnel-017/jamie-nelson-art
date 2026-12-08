import { afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import { randomUUID } from "node:crypto";
import { budgetResponse, inspectBudget } from "../../../server/services/agent/budget/budget.service";
import {
  reserveAnalysis,
  finishAnalysis,
} from "../../../server/services/agent/requirements/design-drafts.service";
import {
  authorizeWorker, workerBudget,
} from "../../../server/services/agent/budget/worker-budget.service";
import {
  claimTechnicalDesignJob, finishTechnicalDesignJob, reserveTechnicalDesignJob,
} from "../../../server/services/agent/implementation/technical-design-jobs.service";
import { createServer } from "node:http";
import { once } from "node:events";
import { createApp, createRouter, toNodeListener } from "h3";
import messages from "../../../server/api/agent/technical-jobs/[id]/implementation/v1/messages.post";
import responses from "../../../server/api/agent/technical-jobs/[id]/responses.post";
import { serverSupabaseServiceRole } from "#supabase/server";

import {
  responsesConfig,
  chatModel,
  createDesignRequest,
  localDb,
  modelInput,
  owner,
  success,
  usage,
} from "../../helpers/design-budget";

vi.mock("#supabase/server", () => ({ serverSupabaseServiceRole: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const defaultAllowance = 2_000_000;
const workerUsage = {
  input_tokens: 10,
  output_tokens: 5,
  total_tokens: 15,
  input_tokens_details: { cached_tokens: 0 },
};
const workerTokens = workerUsage.input_tokens + workerUsage.output_tokens;
const workerInputBound = responsesConfig.planningInputTokenBound;
const workerRequest = { model: "gpt-5.4", input: [], stream: true };

async function setupJob(
  t: TestContext,
  allowance = defaultAllowance,
  selection: Partial<Parameters<typeof reserveTechnicalDesignJob>[1]> = {},
) {
  vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", String(allowance));
  vi.stubEnv("AI_DESIGN_WORKER_SECRET", "test-only-worker-secret-at-least-32-bytes");
  const db = localDb();
  const id = await createDesignRequest(db);
  t.onTestFinished(async () => { await db.from("design_requests").delete().eq("id", id); });
  const run = { runId: "44", runAttempt: 1 };
  const submissionId = randomUUID();
  await reserveAnalysis(db, {
    requestId: id, userId: owner, submissionId, baseVersion: 0, payloadHash: "worker", limit: 4,
  });
  await finishAnalysis(db, {
    requestId: id, userId: owner, submissionId, baseVersion: 0,
    analysis: {
      response: "Approved",
      plan: { steps: [{ id: "step-1", action: "Make gallery blue", target: "/gallery" }] },
      requirements: ["Make gallery blue"],
      ambiguities: [],
      clarifying_questions: [],
      ready: true,
    },
    answers: [],
    limit: 4,
  });
  const { job } = await reserveTechnicalDesignJob(db, {
    requestId: id, userId: owner, repositorySha: "a".repeat(40),
    model: "gpt-5.4", promptVersion: "image-implementation-v1",
    ...selection,
  });
  expect((await claimTechnicalDesignJob(db, job.id, run)).claimed).toBe(true);
  return { db, id, job, run };
}

async function startWorkerServer(
  t: TestContext,
  db: ReturnType<typeof localDb>,
  router: ReturnType<typeof createRouter>,
  config = responsesConfig,
) {
  vi.mocked(serverSupabaseServiceRole).mockReturnValue(db);
  vi.stubGlobal("setHeader", () => {});
  vi.stubGlobal("useRuntimeConfig", () => config);
  const server = createServer(toNodeListener(createApp().use(router)));
  t.onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return `http://127.0.0.1:${port}`;
}

function mockResponses(reply: typeof fetch) {
  const transport = fetch;
  vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
    String(url) === "https://api.openai.com/v1/responses" ? reply(url, init) : transport(url, init),
  );
}

function sendWorkerRequest(endpoint: string, token: string, body: object) {
  return fetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function setupImplementation(t: TestContext, allowance?: number) {
  const fixture = await setupJob(t, allowance);
  const { db, job, run } = fixture;
  const { token } = await authorizeWorker(db, job.id, run);
  const url = await startWorkerServer(t, db, createRouter().post("/jobs/:id/responses", responses));
  const endpoint = (id = job.id) => `${url}/jobs/${id}/responses`;
  const send = (body: object = workerRequest, jobId = job.id) => sendWorkerRequest(endpoint(jobId), token, body);
  return { ...fixture, token, endpoint: endpoint(), send };
}

function completedResponse(id = "resp_worker") {
  return { id, model: "gpt-5.4", service_tier: "default", status: "completed", usage: workerUsage };
}

function streamEvents(...events: object[]) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
}

function completedStream() {
  return streamEvents({ type: "response.completed", response: completedResponse() });
}

function truncatedStream() {
  return streamEvents({ type: "response.created", response: { id: "resp_worker" } });
}

async function expectImplementationStopped(
  { db, id, job, run, send }: Awaited<ReturnType<typeof setupImplementation>>,
  expected: object,
) {
  const attempted = await db.rpc("finish_technical_design_job", {
    p_job_id: job.id, p_run_id: run.runId, p_run_attempt: run.runAttempt,
  });
  expect(attempted.data).toBe(false);
  await expect(finishTechnicalDesignJob(db, job.id, run)).rejects.toMatchObject({ code: "BUDGET_STOP" });
  const stopped = await inspectBudget(localDb(), { p_id: id, p_owner: owner });
  expect(stopped).toMatchObject({ status: "stopped", ...expected });
  expect((await send()).status).toBe(422);
  await expect(authorizeWorker(db, job.id, run)).rejects.toMatchObject({ code: "BUDGET_STOP" });
  expect(await inspectBudget(localDb(), { p_id: id, p_owner: owner })).toEqual(stopped);
  return stopped;
}

async function expectImplementationCompleted({ db, job, run, send }: Awaited<ReturnType<typeof setupImplementation>>) {
  await workerBudget(db, job.id, run, true);
  await finishTechnicalDesignJob(db, job.id, run);
  await finishTechnicalDesignJob(db, job.id, run);
  expect((await send()).status).toBe(403);
}

async function expectImplementationCharge({ db, id }: Awaited<ReturnType<typeof setupImplementation>>, allowance: number) {
  const balance = await inspectBudget(db, { p_id: id, p_owner: owner });
  expect(balance).toMatchObject({
    status: "running",
    allowance_tokens: allowance,
    spent_tokens: workerTokens,
    reservation: null,
    stages: { implementation: { requests: 1, spent_tokens: workerTokens } },
  });
}

it("scopes worker authorization to its job and run, then completes after settling usage", async (t) => {
  const worker = await setupImplementation(t);
  const { db, job, run, send } = worker;
  const upstream = vi.fn(async () => completedStream());
  mockResponses(upstream);

  await expect(authorizeWorker(db, job.id, { ...run, runId: "45" })).rejects.toMatchObject({ statusCode: 403 });
  expect((await send(workerRequest, randomUUID())).status).toBe(401);
  expect((await send()).status).toBe(200);
  await expectImplementationCharge(worker, defaultAllowance);
  await expectImplementationCompleted(worker);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it.for(["complete", "truncated", "missing usage"])("Claude worker accounts for a %s Messages stream", async (mode, t) => {
  const model = "claude-sonnet-4-6";
  const { db, id, job, run } = await setupJob(t, defaultAllowance, {
    model, implementationRunner: "claude-code",
  });
  expect(job).toMatchObject({ implementation_runner: "claude-code", model });
  const { token } = await authorizeWorker(db, job.id, run);
  const config = { ...responsesConfig, anthropicApiKey: "test-key" };
  const router = createRouter()
    .post("/jobs/:id/responses", responses)
    .post("/jobs/:id/implementation/v1/messages", messages);
  const base = await startWorkerServer(t, db, router, config);
  const realFetch = fetch;
  const upstream = vi.fn(async () => {
    const events = [
      { type: "message_start", message: {
        type: "message", id: "msg_test", model, usage: {
          input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 1,
        },
      } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: mode === "missing usage" ? {} : { input_tokens: 12, output_tokens: 5 } },
    ];
    return streamEvents(...events, ...(mode !== "truncated" ? [{ type: "message_stop" }] : []));
  });
  vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(url) === `https://api.anthropic.com/v1/models/${model}`) {
      return Promise.resolve(Response.json({ type: "model", id: model, max_input_tokens: 1_000_000, max_tokens: 32_000 }));
    }
    if (String(url) === "https://api.anthropic.com/v1/messages") return upstream();
    return realFetch(url, init);
  });
  const send = (jobId: string) => sendWorkerRequest(`${base}/jobs/${jobId}/implementation/v1/messages?beta=true`, token, {
    model, messages: [{ role: "user", content: "Implement the approved design" }], max_tokens: 1000, stream: true,
  });

  expect((await send(randomUUID())).status).toBe(401);
  expect((await sendWorkerRequest(`${base}/jobs/${job.id}/responses`, token, workerRequest)).status).toBe(403);
  expect(upstream).not.toHaveBeenCalled();
  expect((await send(job.id)).status).toBe(mode === "complete" ? 200 : 422);
  expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject(
    mode === "complete"
      ? { status: "running", spent_tokens: 67, stages: { implementation: { input_tokens: 62, cached_tokens: 30, output_tokens: 5 } } }
      : { status: "stopped", spent_tokens: 0 },
  );
  expect(upstream).toHaveBeenCalledOnce();
});

it("stops the worker when its next call cannot reserve the input bound", async (t) => {
  const allowance = workerInputBound + workerTokens * 2;
  const worker = await setupImplementation(t, allowance);
  const upstream = vi.fn(async () => completedStream());
  mockResponses(upstream);

  expect((await worker.send()).status).toBe(200);
  await expectImplementationCharge(worker, allowance);
  const rejected = await worker.send();
  expect(rejected.status).toBe(422);
  expect(await rejected.json()).toMatchObject({ data: { code: "BUDGET_STOP" } });
  await expectImplementationStopped(worker, {
    reservation: null, stop_reason: "insufficient_tokens", spent_tokens: workerTokens,
  });
  expect(upstream).toHaveBeenCalledTimes(1);
});

it("rejects overlapping worker calls and settles the first call", async (t) => {
  const worker = await setupImplementation(t);
  const { db, id, job, run, send } = worker;
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const untilReleased = new Promise<void>((resolve) => { release = resolve; });
  const slowCall = vi.fn(async () => {
    markStarted();
    await untilReleased;
    return completedStream();
  });
  mockResponses(slowCall);

  const firstCall = send();
  try {
    await Promise.race([started, firstCall]);
    expect((await send()).status).toBe(409);
    await expect(authorizeWorker(db, job.id, run)).rejects.toMatchObject({ code: "BUDGET_IN_PROGRESS" });
    expect(await inspectBudget(localDb(), { p_id: id, p_owner: owner })).toMatchObject({
      status: "running", reservation: { stage: "implementation" },
    });
  } finally {
    release();
    expect((await firstCall).status).toBe(200);
  }
  await expectImplementationCompleted(worker);
  expect(slowCall).toHaveBeenCalledTimes(1);
});

it.for([
  ["missing usage", () => {
    const { id, model, service_tier, status } = completedResponse();
    return streamEvents({ type: "response.completed", response: { id, model, service_tier, status } });
  }],
  ["upstream failure", () => new Response("Controlled failure", { status: 503 })],
  ["truncated stream", truncatedStream],
] as const)("keeps the worker reservation after %s", async ([_name, reply], t) => {
  const worker = await setupImplementation(t);
  const upstream = vi.fn(async () => reply());
  mockResponses(upstream);
  const before = await inspectBudget(localDb(), { p_id: worker.id, p_owner: owner });

  expect((await worker.send()).status).toBe(422);
  const stopped = await expectImplementationStopped(worker, {
    reservation: { stage: "implementation" },
    stop_reason: "unknown_usage",
    spent_tokens: before.spent_tokens,
  });
  expect(stopped.stages).toEqual(before.stages);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it.for([
  ["an unresolved provider reference", { input: [{ type: "item_reference", id: "unresolved" }] }],
  ["a hosted tool", { tools: [{ type: "web_search" }, { type: "image_generation" }, { type: "mcp", server_url: "https://controlled.invalid" }] }],
  ["a forged update", { update_id: randomUUID(), stage: "analysis" }],
  ["an alternate provider", { model: "foreign-model", base_url: "https://controlled.invalid" }],
] as const)("stops the worker before forwarding %s", async ([_name, input], t) => {
  const worker = await setupImplementation(t);
  const upstream = vi.fn(async () => completedStream());
  mockResponses(upstream);

  expect((await worker.send({ ...workerRequest, ...input })).status).toBe(422);
  await expectImplementationStopped(worker, { reservation: null });
  expect(upstream).not.toHaveBeenCalled();
});

describe.skipIf(!process.env.BUDGET_CLI_PROXY)("worker CLI", () => {
  it.for([
    { name: "tool follow-up", compact: false },
    { name: "compaction", compact: true },
  ])("settles CLI usage through $name", async ({ compact }, t) => {
    const worker = await setupImplementation(t);
    const requestKinds: string[] = [];
    let calls = 0;
    mockResponses(async (_url, init) => {
      calls++;
      const id = `resp_${calls}`;
      const item = calls === 1
        ? { type: "function_call", call_id: "call_1", name: "get_goal", arguments: "{}" }
        : { type: "message", role: "assistant", id: `msg_${calls}`, content: [{ type: "output_text", text: "Complete" }] };
      const payload = JSON.parse(String(init?.body));
      const metadata = payload.client_metadata?.["x-codex-turn-metadata"];
      if (metadata) requestKinds.push(JSON.parse(metadata).request_kind);
      return streamEvents(
        { type: "response.created", response: { id } },
        { type: "response.output_item.done", item },
        { type: "response.completed", response: completedResponse(id) },
      );
    });

    const { runBudgetCli } = await import("../../helpers/design-budget-cli.mjs");
    const result = await runBudgetCli(worker.endpoint, worker.token, compact);
    expect(result.code, result.stderr).toBe(0);
    expect(calls).toBeGreaterThanOrEqual(2);
    if (compact) expect(requestKinds).toContain("compaction");
    await expectImplementationCompleted(worker);
  });

  it("retains the reservation when the CLI stream drops", async (t) => {
    const worker = await setupImplementation(t);
    const upstream = vi.fn(async () => truncatedStream());
    mockResponses(upstream);
    const before = await inspectBudget(localDb(), { p_id: worker.id, p_owner: owner });

    const { runBudgetCli } = await import("../../helpers/design-budget-cli.mjs");
    await runBudgetCli(worker.endpoint, worker.token);
    const stopped = await expectImplementationStopped(worker, {
      reservation: { stage: "implementation" },
      stop_reason: "unknown_usage",
      spent_tokens: before.spent_tokens,
    });
    expect(stopped.stages).toEqual(before.stages);
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});

it.for([
  { context: "short", inputTokens: 1_000, cachedTokens: 500 },
  { context: "long", inputTokens: 300_000, cachedTokens: 100_000 },
])("charges $context implementation context to the original analysis budget", async ({ inputTokens, cachedTokens }, t) => {
  const { db, id } = await setupJob(t);
  await chatModel(db, id, "analysis", success).generate(modelInput);
  const outputTokens = 100;
  const implementationTokens = inputTokens + outputTokens;
  const responseUsage = {
    input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: implementationTokens,
    input_tokens_details: { cached_tokens: cachedTokens },
  };
  await budgetResponse({ ...responsesConfig, aiModel: workerRequest.model }, db, id, owner, "implementation", {
    ...workerRequest, tools: [{ type: "function", name: "shell", parameters: {} }],
  }, async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      model: workerRequest.model, max_output_tokens: responsesConfig.aiMaxOutputTokens, service_tier: "default",
    });
    return streamEvents({
      type: "response.completed",
      response: { ...completedResponse(), usage: responseUsage },
    });
  });
  const analysisTokens = usage.input_tokens + usage.output_tokens;
  expect(await inspectBudget(localDb(), { p_id: id, p_owner: owner })).toMatchObject({
    spent_tokens: analysisTokens + implementationTokens,
    reservation: null,
    stages: { implementation: { spent_tokens: implementationTokens } },
  });
});

it("retains the next implementation reservation when the stream never completes", async (t) => {
  const { db, id } = await setupJob(t);
  const config = { ...responsesConfig, aiModel: workerRequest.model };
  await chatModel(db, id, "analysis", success).generate(modelInput);
  await budgetResponse(config, db, id, owner, "implementation", workerRequest, async () => completedStream());

  await expect(budgetResponse(config, db, id, owner, "implementation", workerRequest, async () =>
    streamEvents({ type: "response.created" }),
  )).rejects.toMatchObject({ code: "BUDGET_STOP" });
  expect(await inspectBudget(localDb(), { p_id: id, p_owner: owner })).toMatchObject({
    status: "stopped",
    reservation: { stage: "implementation" },
  });
});

it('reserves the configured input bound for image requests before forwarding', async () => {
  vi.stubEnv('AI_DESIGN_BUDGET_TOKENS', '2000000');
  const db = localDb(); const id = await createDesignRequest(db);
  try {
    await budgetResponse({ ...responsesConfig, aiModel: 'gpt-5.4' }, db, id, owner, 'analysis', {
      model: 'gpt-5.4', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,ZmFrZQ==', detail: 'original' }] }],
    }, async () => {
      expect(await inspectBudget(localDb(), { p_id: id, p_owner: owner })).toMatchObject({ reservation: { amount_tokens: workerInputBound + responsesConfig.aiMaxOutputTokens } });
      return Response.json({ id: 'resp_image', model: 'gpt-5.4', service_tier: 'default', status: 'completed', usage: { input_tokens: 12001, output_tokens: 5, total_tokens: 12006, input_tokens_details: { cached_tokens: 0 } } });
    });
    expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject({ status: 'running', reservation: null, spent_tokens: 12006 });
  } finally { await db.from('design_requests').delete().eq('id', id); }
});
