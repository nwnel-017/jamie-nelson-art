import { afterEach, expect, it, vi, type TestContext } from "vitest";
import { randomUUID } from "node:crypto";
import { inspectBudget } from "../../../server/services/agent/budget/budget.service";
import { budgetMessages } from "../../../server/services/agent/budget/messages.service";
import {
  reserveAnalysis,
  finishAnalysis,
} from "../../../server/services/agent/requirements/design-drafts.service";
import {
  authorizeWorker, workerBudget,
} from "../../../server/services/agent/budget/worker-budget.service";
import {
  claimTechnicalDesignJob, finishTechnicalDesignJob, recordTechnicalDesignPublication, reserveTechnicalDesignJob,
} from "../../../server/services/agent/implementation/technical-design-jobs.service";
import { createServer } from "node:http";
import { once } from "node:events";
import { createApp, createRouter, toNodeListener } from "h3";
import messages from "../../../server/api/agent/technical-jobs/[id]/implementation/v1/messages.post";
import { serverSupabaseServiceRole } from "#supabase/server";

import {
  analysisModel,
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
const model = "claude-sonnet-4-6";
const countedInput = 10;
const outputCap = 8192;
const runtimeConfig = { anthropicApiKey: "test-key", aiMaxOutputTokens: outputCap };
const messagesConfig = { model, apiKey: "test-key", outputCap };
const workerTokens = 15;
const workerRequest = {
  model, messages: [{ role: "user", content: "Implement the approved design" }], max_tokens: 1000, stream: true,
};

async function setupJob(t: TestContext, allowance = defaultAllowance) {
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
    model, promptVersion: "image-implementation-v1",
  });
  expect((await claimTechnicalDesignJob(db, job.id, run)).claimed).toBe(true);
  return { db, id, job, run };
}

async function startWorkerServer(t: TestContext, db: ReturnType<typeof localDb>) {
  vi.mocked(serverSupabaseServiceRole).mockReturnValue(db);
  vi.stubGlobal("setHeader", () => {});
  vi.stubGlobal("useRuntimeConfig", () => runtimeConfig);
  const router = createRouter().post("/jobs/:id/implementation/v1/messages", messages);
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

// Answer Anthropic model lookups and send Messages calls to `reply`.
function claudeFetch(reply: typeof fetch, transport: typeof fetch = fetch, inputTokens = countedInput): typeof fetch {
  return (url, init) => {
    if (String(url) === `https://api.anthropic.com/v1/models/${model}`) {
      return Promise.resolve(Response.json({ type: "model", id: model, max_input_tokens: 1_000_000, max_tokens: 32_000 }));
    }
    if (String(url) === "https://api.anthropic.com/v1/messages/count_tokens")
      return Promise.resolve(Response.json({ input_tokens: inputTokens }));
    if (String(url) === "https://api.anthropic.com/v1/messages") return reply(url, init);
    return transport(url, init);
  };
}

function mockClaude(reply: typeof fetch) {
  vi.stubGlobal("fetch", claudeFetch(reply));
}

function streamEvents(...events: object[]) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
}

function messageStart(startUsage: object = { input_tokens: 10, output_tokens: 1 }) {
  return { type: "message_start", message: { type: "message", id: "msg_test", model, usage: startUsage } };
}

function completedStream(startUsage?: object, finalUsage: object = { output_tokens: 5 }, stopReason = "end_turn") {
  return streamEvents(
    messageStart(startUsage),
    { type: "message_delta", delta: { stop_reason: stopReason }, usage: finalUsage },
    { type: "message_stop" },
  );
}

async function setupImplementation(t: TestContext, allowance?: number) {
  const fixture = await setupJob(t, allowance);
  const { db, job, run } = fixture;
  const { token } = await authorizeWorker(db, job.id, run);
  const url = await startWorkerServer(t, db);
  const send = (body: object = workerRequest, jobId = job.id) => fetch(`${url}/jobs/${jobId}/implementation/v1/messages?beta=true`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { ...fixture, send };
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

it("scopes worker authorization to its job and run, then completes after settling usage", async (t) => {
  const worker = await setupImplementation(t);
  const { db, id, job, run, send } = worker;
  const upstream = vi.fn(async () => completedStream());
  mockClaude(upstream);

  await expect(authorizeWorker(db, job.id, { ...run, runId: "45" })).rejects.toMatchObject({ statusCode: 403 });
  expect((await send(workerRequest, randomUUID())).status).toBe(401);
  expect((await send()).status).toBe(200);
  expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject({
    status: "running",
    spent_tokens: workerTokens,
    reservation: null,
    stages: { implementation: { requests: 1, spent_tokens: workerTokens } },
  });
  await expectImplementationCompleted(worker);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it("uses Anthropic’s counted input for settlement", async (t) => {
  const { id, db, send } = await setupImplementation(t);
  mockClaude(async () => completedStream(
    { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 1 },
    { input_tokens: 12, output_tokens: 5 },
  ));

  expect((await send()).status).toBe(200);
  expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject({
    status: "running", spent_tokens: 15, stages: { implementation: { input_tokens: 10, cached_tokens: 10, output_tokens: 5 } },
  });
});

it("stops the worker when its next call cannot cover the counted input and minimum output", async (t) => {
  const worker = await setupImplementation(t, countedInput + workerTokens + 15);
  const upstream = vi.fn(async () => completedStream());
  mockClaude(upstream);

  expect((await worker.send()).status).toBe(200);
  const rejected = await worker.send();
  expect(rejected.status).toBe(422);
  expect(await rejected.json()).toMatchObject({ data: { code: "BUDGET_STOP" } });
  await expectImplementationStopped(worker, {
    reservation: null, stop_reason: "insufficient_tokens", spent_tokens: workerTokens,
  });
  expect(upstream).toHaveBeenCalledTimes(1);
});

it("rejects a manual thinking call when its output floor would exceed the balance", async (t) => {
  const { send, db, id } = await setupImplementation(t, 1034);
  const upstream = vi.fn(async () => completedStream());
  mockClaude(upstream);

  expect((await send({
    ...workerRequest, max_tokens: 2048, thinking: { type: "enabled", budget_tokens: 1024 },
  })).status).toBe(422);
  expect(upstream).not.toHaveBeenCalled();
  expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject({
    reservation: null, stop_reason: "insufficient_tokens", spent_tokens: 0,
  });
});

it("a worker count error spends nothing and a tool follow-up can settle at max_tokens", async (t) => {
  const { send, db, id } = await setupImplementation(t, 70);
  const upstream = vi.fn<typeof fetch>()
    .mockImplementationOnce(async () => completedStream(undefined, { output_tokens: 5 }, "tool_use"))
    .mockImplementationOnce(async (_url, init) => {
      expect(JSON.parse(String(init?.body)).max_tokens).toBe(45);
      return completedStream(undefined, { output_tokens: 45 }, "max_tokens");
    });
  const claude = claudeFetch(upstream);
  let countFails = true;
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) =>
    countFails && String(url).endsWith("/count_tokens")
      ? Promise.resolve(new Response(null, { status: 503 }))
      : claude(url, init),
  );

  expect((await send()).status).toBe(502);
  expect(upstream).not.toHaveBeenCalled();
  expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject({
    reservation: null, status: "running", spent_tokens: 0,
  });
  countFails = false;
  expect((await send()).status).toBe(200);
  const followUp = await send({
    ...workerRequest,
    messages: [...workerRequest.messages,
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "gallery contents" }] },
    ],
  });
  expect(followUp.status).toBe(200);
  expect(await followUp.text()).toContain('"stop_reason":"max_tokens"');
  expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject({
    reservation: null, spent_tokens: 70, stages: { implementation: { requests: 2 } },
  });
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
  mockClaude(slowCall);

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
  ["missing usage", () => completedStream(undefined, {})],
  ["upstream failure", () => new Response("Controlled failure", { status: 503 })],
  ["dropped stream", () => streamEvents(messageStart())],
  ["stream without message_stop", () => streamEvents(messageStart(), { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } })],
] as const)("charges the full admitted cap after %s", async ([_name, reply], t) => {
  const worker = await setupImplementation(t);
  const upstream = vi.fn(async () => reply());
  mockClaude(upstream);

  expect((await worker.send()).status).toBe(502);
  const budget = await inspectBudget(localDb(), { p_id: worker.id, p_owner: owner });
  expect(budget).toMatchObject({
    status: "running", reservation: null, spent_tokens: countedInput + workerRequest.max_tokens,
  });
  expect(budget.stages).toEqual({});
  const { data: completed, error } = await worker.db.rpc("finish_technical_design_job", {
    p_job_id: worker.job.id, p_run_id: worker.run.runId, p_run_attempt: worker.run.runAttempt,
  });
  expect(error).toBeNull();
  expect(completed).toBe(false);
  await expect(recordTechnicalDesignPublication(worker.db, worker.job.id, worker.run, {
    prNumber: 17, head: "a".repeat(40),
  }, {
    token: "fake", repository: "test/project", repositoryId: "123", workflowRef: "master",
    sourceRef: "master", backendUrl: "https://backend.example",
  })).rejects.toMatchObject({ code: "BUDGET_STOP" });
  expect(upstream).toHaveBeenCalledTimes(1);
});

it.for([
  ["a hosted tool", { tools: [{ type: "web_search_20250305", name: "web_search" }] }],
  ["a file reference", { messages: [{ role: "user", content: [{ type: "image", source: { type: "file", file_id: "file_1" } }] }] }],
  ["a forged update", { update_id: randomUUID(), stage: "analysis" }],
  ["another model", { model: "claude-other" }],
] as const)("stops the worker before forwarding %s", async ([_name, input], t) => {
  const worker = await setupImplementation(t);
  const upstream = vi.fn(async () => completedStream());
  mockClaude(upstream);

  expect((await worker.send({ ...workerRequest, ...input })).status).toBe(422);
  await expectImplementationStopped(worker, { reservation: null });
  expect(upstream).not.toHaveBeenCalled();
});

it.for([
  { context: "short", inputTokens: 1_000, cachedTokens: 500 },
  { context: "long", inputTokens: 300_000, cachedTokens: 100_000 },
])("charges $context implementation context to the original analysis budget", async ({ inputTokens, cachedTokens }, t) => {
  const { db, id } = await setupJob(t);
  await analysisModel(db, id, "analysis", success).generate(modelInput);
  const outputTokens = 100;
  const implementationTokens = inputTokens + outputTokens;
  await budgetMessages(messagesConfig, db, id, owner, { ...workerRequest, max_tokens: outputCap }, undefined, claudeFetch(async (_url, init) => {
    expect(JSON.parse(String(init?.body))).toMatchObject({ model, max_tokens: outputCap });
    return completedStream(
      { input_tokens: inputTokens - cachedTokens, cache_read_input_tokens: cachedTokens, output_tokens: 1 },
      { output_tokens: outputTokens },
    );
  }, fetch, inputTokens));
  const analysisTokens = usage.input_tokens + usage.output_tokens;
  expect(await inspectBudget(localDb(), { p_id: id, p_owner: owner })).toMatchObject({
    spent_tokens: analysisTokens + implementationTokens,
    reservation: null,
    stages: { implementation: { spent_tokens: implementationTokens } },
  });
});

it("counts the same image request and caps output at the remaining balance", async (t) => {
  const { db, id } = await setupJob(t, 12065);
  const body = {
    ...workerRequest,
    max_tokens: outputCap,
    tools: [{ name: "read", input_schema: { type: "object" } }],
    messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "ZmFrZQ==" } }] }],
  };
  const upstream = claudeFetch(async (_url, init) => {
    expect(JSON.parse(String(init?.body))).toEqual({ ...body, max_tokens: 64 });
    return completedStream({ input_tokens: 12002, output_tokens: 1 });
  });
  const count = vi.fn<typeof fetch>(async (_url, init) => {
    expect(JSON.parse(String(init?.body))).toEqual({ model, messages: body.messages, tools: body.tools });
    return Response.json({ input_tokens: 12001 });
  });
  await budgetMessages(messagesConfig, db, id, owner, body, undefined, (url, init) =>
    String(url).endsWith("/count_tokens") ? count(url, init) : upstream(url, init));
  expect(count).toHaveBeenCalledTimes(1);
  expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject({ status: "running", reservation: null, spent_tokens: 12006 });
});

it("a preview revision draws from the published build's remaining allowance", async (t) => {
  const { db, id, job, run, send } = await setupImplementation(t, 70);
  mockClaude(async () => completedStream());
  expect((await send()).status).toBe(200);
  const { data: published, error: publicationError } = await db.rpc("record_technical_design_publication", {
    p_job_id: job.id, p_run_id: run.runId, p_run_attempt: run.runAttempt,
    p_pr_number: 17, p_head_sha: "b".repeat(40),
  });
  expect(publicationError).toBeNull();
  expect(published).toBe(true);
  await finishTechnicalDesignJob(db, job.id, run);

  const { data, error } = await db.rpc("submit_preview_feedback", {
    p_design_id: id, p_repository_sha: "b".repeat(40), p_feedback: "Make the blue lighter",
  });
  expect(error).toBeNull();
  expect(data).toMatchObject({ state: "created" });
  const revisionId = (data as { job_id: string }).job_id;
  const revisionRun = { runId: "45", runAttempt: 1 };
  expect((await claimTechnicalDesignJob(db, revisionId, revisionRun)).claimed).toBe(true);
  const { token } = await authorizeWorker(db, revisionId, revisionRun);
  vi.unstubAllGlobals();
  const url = await startWorkerServer(t, db);
  const revised = vi.fn(async (_url, init: RequestInit | undefined) => {
    expect(JSON.parse(String(init?.body)).max_tokens).toBe(45);
    return completedStream();
  });
  mockClaude(revised);
  const response = await fetch(`${url}/jobs/${revisionId}/implementation/v1/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(workerRequest),
  });
  expect(response.status).toBe(200);
  expect(revised).toHaveBeenCalledTimes(1);
  expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject({
    spent_tokens: 30, reservation: null, stages: { implementation: { requests: 2 } },
  });
});
