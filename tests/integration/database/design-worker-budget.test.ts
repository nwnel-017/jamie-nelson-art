import { afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import { randomUUID } from "node:crypto";
import { budgetResponse, inspectBudget } from "../../../server/services/design-budget.service";
import {
  getRequestWithDraft,
  reserveAnalysis,
  finishAnalysis,
} from "../../../server/services/design-drafts.service";
import {
  authorizeVerification, authorizeWorker, verificationBudget, workerBudget,
} from "../../../server/services/design-worker-budget.service";
import {
  claimTechnicalDesignJob, finishTechnicalDesignJob, reserveTechnicalDesignJob,
} from "../../../server/services/technical-design-jobs.service";
import { createServer } from "node:http";
import { once } from "node:events";
import { createApp, createRouter, toNodeListener } from "h3";
import verificationBudgetEndpoint from "../../../server/api/agent/technical-jobs/[id]/verification-budget.post";
import verificationResponses from "../../../server/api/agent/technical-jobs/[id]/verification-responses.post";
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
    model: "gpt-5.4", promptVersion: "image-implementation-v1",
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
  expect(Number(balance.allowance_tokens) - Number(balance.spent_tokens)).toBe(allowance - workerTokens);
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
  await expectImplementationStopped(worker, {
    reservation: { stage: "implementation" },
    stop_reason: "unknown_usage",
    spent_tokens: before.spent_tokens,
    stages: before.stages,
  });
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
    await expectImplementationStopped(worker, {
      reservation: { stage: "implementation" },
      stop_reason: "unknown_usage",
      spent_tokens: before.spent_tokens,
      stages: before.stages,
    });
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});

it('review and repair share the design token allowance and reject completed worker tokens', async (t) => {
  const { db, id, job } = await setupJob(t);
  await chatModel(db, id, 'analysis', success).generate(modelInput);
  await chatModel(db, id, 'clarification', success).generate(modelInput);
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'review-test' };
  const transport = fetch;
  let calls = 0;
  vi.stubGlobal('fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(url).includes('token.actions.githubusercontent.com/.well-known/jwks')) return Response.json({ keys: [jwk] });
    if (String(url).includes('api.github.com/repos/owner/project/pulls/7')) return Response.json({ state: 'open', head: { sha: 'a'.repeat(40), ref: `agent/design-${id}`, repo: { full_name: 'owner/project' } } });
    if (String(url) !== 'https://api.openai.com/v1/responses') return transport(url, init);
    calls++;
    return new Response(JSON.stringify({ id: 'resp_review', model: 'gpt-5.4', service_tier: 'default', status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } } }));
  });
  await budgetResponse({ ...responsesConfig, aiModel: 'gpt-5.4' }, db, id, owner, 'implementation', { model: 'gpt-5.4', input: [] });
  const config = {
    ...responsesConfig,
    planningGithubToken: "fake",
    planningRepository: "owner/project",
    planningRepositoryId: "123",
    planningWorkflowRef: "trusted",
    planningSourceRef: "master",
    planningBackendUrl: "https://backend.test",
    planningCodexModel: "gpt-5.4",
  };
  const router = createRouter()
    .post("/jobs/:id/responses", verificationResponses)
    .post("/jobs/:id/budget", verificationBudgetEndpoint);
  const url = await startWorkerServer(t, db, router, config);
  const send = (token: string, jobId = job.id) => sendWorkerRequest(`${url}/jobs/${jobId}/responses`, token, {
    model: workerRequest.model, input: [],
  });
  for (const [runId, stage] of [['45', 'verification'], ['45', 'repair'], ['46', 'verification']] as const) {
    const scope = { runId, runAttempt: 1, stage, head: 'a'.repeat(40), contextRunId: '44', prNumber: 7 };
    const identity = await new SignJWT({ sub: 'repo:owner/project:ref:refs/heads/trusted', repository: 'owner/project', repository_id: '123', ref: 'refs/heads/trusted', workflow_ref: 'owner/project/.github/workflows/verify-design-pr.yml@refs/heads/trusted', event_name: 'workflow_dispatch', runner_environment: 'github-hosted', run_id: runId, run_attempt: '1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'review-test' }).setIssuedAt().setExpirationTime('5m').setIssuer('https://token.actions.githubusercontent.com').setAudience('https://backend.test/technical-design-jobs').sign(privateKey);
    const budgetRequest = (action: string, extra = {}) => transport(`${url}/jobs/${job.id}/budget`, { method: 'POST', headers: { authorization: `Bearer ${identity}`, 'content-type': 'application/json' }, body: JSON.stringify({ action, stage, head: scope.head, contextRunId: '44', prNumber: 7, ...extra }) });
    expect((await budgetRequest('authorize', { contextRunId: '999' })).status).toBe(403);
    expect((await budgetRequest('authorize', { head: 'b'.repeat(40) })).status).toBe(403);
    const authorization = await budgetRequest('authorize');
    expect(authorization.status).toBe(200);
    const { token } = await authorization.json();
    expect((await send(token, randomUUID())).status).toBe(401);
    expect((await send(token)).status).toBe(200);
    expect((await budgetRequest('complete')).status).toBe(200);
    if (stage === 'repair') expect((await budgetRequest('dispatch')).status).toBe(200);
    expect((await send(token)).status).not.toBe(200);
  }
  expect(calls).toBe(4);
  const chatTokens = usage.input_tokens + usage.output_tokens;
  const verificationTokens = workerTokens * 2;
  expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject({
    status: "running",
    reservation: null,
    spent_tokens: chatTokens * 2 + workerTokens * 2 + verificationTokens,
    stages: {
      analysis: { spent_tokens: chatTokens },
      clarification: { spent_tokens: chatTokens },
      implementation: { spent_tokens: workerTokens },
      verification: { spent_tokens: verificationTokens },
      repair: { spent_tokens: workerTokens },
    },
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

  await expect(budgetResponse(config, db, id, owner, "implementation", workerRequest, async () => truncatedStream()))
    .rejects.toMatchObject({ code: "BUDGET_STOP" });
  expect(await inspectBudget(localDb(), { p_id: id, p_owner: owner })).toMatchObject({
    status: "stopped",
    reservation: { stage: "implementation" },
  });
});

async function setupVerification(
  t: TestContext,
  { allowance = defaultAllowance, reply = async () => Response.json(completedResponse()) }: {
    allowance?: number;
    reply?: typeof fetch;
  } = {},
) {
  const fixture = await setupJob(t, allowance);
  const { db, id, job, run } = fixture;
  const upstream = vi.fn(reply).mockImplementationOnce(async () => Response.json(completedResponse()));
  mockResponses(upstream);
  await budgetResponse({ ...responsesConfig, aiModel: workerRequest.model }, db, id, owner, "implementation", {
    model: workerRequest.model, input: [],
  });
  const url = await startWorkerServer(t, db, createRouter().post("/jobs/:id/responses", verificationResponses));
  const scope = {
    runId: "45", runAttempt: 1, stage: "verification" as const,
    head: "a".repeat(40), contextRunId: run.runId, prNumber: 7,
  };
  const authorize = (workerScope: Parameters<typeof authorizeVerification>[2] = scope) =>
    authorizeVerification(db, job.id, workerScope, workerInputBound);
  const send = (token: string) => sendWorkerRequest(`${url}/jobs/${job.id}/responses`, token, {
    model: workerRequest.model, input: [],
  });
  return { ...fixture, scope, upstream, authorize, send };
}

async function expectVerificationStopped(
  { db, id, scope, upstream, authorize }: Awaited<ReturnType<typeof setupVerification>>,
  calls: number,
  reservation: { stage: "verification" } | null = null,
) {
  expect(upstream).toHaveBeenCalledTimes(calls);
  expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject({ status: "stopped", reservation });
  expect((await getRequestWithDraft(db, id, owner)).budget_status).toBe("stopped");
  await expect(authorize({ ...scope, runId: "47", stage: "repair" })).rejects.toMatchObject({ code: "BUDGET_STOP" });
}

it("keeps the verification reservation when a response has no usage", async (t) => {
  const verification = await setupVerification(t, {
    reply: async () => {
      const { id, model, service_tier, status } = completedResponse("resp_review");
      return Response.json({ id, model, service_tier, status });
    },
  });
  const { db, job, scope, authorize, send } = verification;
  const { token } = await authorize();
  expect((await send(token)).status).toBe(422);
  await expect(verificationBudget(db, job.id, scope, "complete")).rejects.toMatchObject({ code: "BUDGET_STOP" });
  expect((await send(token)).status).toBe(422);
  await expectVerificationStopped(verification, 2, { stage: "verification" });
});

it("rejects verification completion before its first inference", async (t) => {
  const verification = await setupVerification(t);
  const { db, job, scope, authorize } = verification;
  const { token } = await authorize();

  await expect(verificationBudget(db, job.id, scope, "complete")).rejects.toMatchObject({ code: "BUDGET_STOP" });
  expect((await verification.send(token)).status).toBe(422);
  await expectVerificationStopped(verification, 1);
});

it("stops before authorizing verification when the remaining allowance is too small", async (t) => {
  const allowance = workerInputBound + workerTokens * 2;
  const verification = await setupVerification(t, { allowance });

  await expect(verification.authorize()).rejects.toMatchObject({ code: "BUDGET_STOP" });
  await expectVerificationStopped(verification, 1);
});

it("stops before authorizing repair when verification spends the remaining allowance", async (t) => {
  const allowance = workerInputBound + workerTokens * 3;
  const verification = await setupVerification(t, { allowance });
  const { db, job, scope, authorize, send } = verification;
  const repairScope = { ...scope, stage: "repair" as const };
  const { token } = await authorize();

  expect((await send(token)).status).toBe(200);
  await verificationBudget(db, job.id, scope, "complete");
  await expect(authorize(repairScope)).rejects.toMatchObject({ code: "BUDGET_STOP" });
  expect((await send(token)).status).toBe(422);
  await expectVerificationStopped(verification, 2);
});

it("rejects completion of a verification rerun that never calls the provider", async (t) => {
  const verification = await setupVerification(t);
  const { db, job, scope, authorize, send } = verification;
  const rerunScope = { ...scope, runId: "46" };
  const firstRun = await authorize();

  expect((await send(firstRun.token)).status).toBe(200);
  await verificationBudget(db, job.id, scope, "complete");

  const rerun = await authorize(rerunScope);
  await expect(verificationBudget(db, job.id, rerunScope, "complete")).rejects.toMatchObject({ code: "BUDGET_STOP" });
  expect((await send(rerun.token)).status).toBe(422);
  await expectVerificationStopped(verification, 2);
});

it("rejects overlapping verification calls and completes the first call", async (t) => {
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const untilReleased = new Promise<void>((resolve) => { release = resolve; });
  const { db, id, job, scope, upstream, authorize, send } = await setupVerification(t, {
    reply: async () => {
      markStarted();
      await untilReleased;
      return Response.json(completedResponse("resp_review"));
    },
  });
  const { token } = await authorize();

  const firstCall = send(token);
  try {
    await Promise.race([started, firstCall]);
    expect((await send(token)).status).toBe(409);
    await expect(authorize()).rejects.toMatchObject({ code: "BUDGET_IN_PROGRESS" });
    expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject({
      status: "running", reservation: { stage: "verification" },
    });
  } finally {
    release();
    expect((await firstCall).status).toBe(200);
  }
  await verificationBudget(db, job.id, scope, "complete");
  expect(upstream).toHaveBeenCalledTimes(2);
});

it.each(['identity', 'status', 'error', 'empty-id', 'cached-overflow', 'response-id', 'event-name', 'after-terminal'])('retains uncertain usage for inconsistent %s responses', async mode => {
  vi.stubEnv('AI_DESIGN_BUDGET_TOKENS', '2000000');
  const db = localDb(); const id = await createDesignRequest(db);
  const result = { id: mode === 'empty-id' ? '' : 'resp_final', model: responsesConfig.aiModel, service_tier: 'default', status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: mode === 'cached-overflow' ? 11 : 0 } } };
  const stream = !['empty-id', 'cached-overflow'].includes(mode);
  const events = [
    { type: 'response.created', response: { id: mode === 'identity' ? 'resp_other' : result.id } },
    ...(mode === 'error' ? [{ type: 'error', message: 'failed' }] : []),
    ...(mode === 'response-id' ? [{ type: 'response.output_text.delta', response_id: 'resp_other', delta: 'text' }] : []),
    { type: mode === 'status' ? 'response.failed' : 'response.completed', response: result },
    ...(mode === 'after-terminal' ? [{ type: 'response.output_text.delta', delta: 'late' }] : []),
  ];
  const fake = vi.fn(async () => new Response(stream ? events.map(event => `${mode === 'event-name' ? 'event: response.failed\n' : ''}data: ${JSON.stringify(event)}\n\n`).join('') : JSON.stringify(result)));
  try {
    await expect(budgetResponse(responsesConfig, db, id, owner, 'analysis', { model: responsesConfig.aiModel, input: [], stream }, fake)).rejects.toMatchObject({ code: 'BUDGET_STOP' });
    expect(await inspectBudget(db, { p_id: id, p_owner: owner })).toMatchObject({ status: 'stopped', spent_tokens: 0, reservation: { stage: 'analysis' } });
    expect(fake).toHaveBeenCalledTimes(1);
  } finally { await db.from('design_requests').delete().eq('id', id); }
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
