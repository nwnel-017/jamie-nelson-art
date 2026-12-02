import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "../../types/supabase/database";
import { callBudgetRpc, budgetResponse } from "../../server/services/design-budget.service";
import { createVerificationModel } from "../../server/utils/agent/model-factory";
import {
  getRequestWithDraft,
  reserveAnalysis,
  finishAnalysis,
} from "../../server/services/design-drafts.service";
import { createTestModel } from "../../server/utils/agent/test-model";
import { VerificationAgent } from "../../server/utils/agent/verification-agent";
import { initialDraftAnalysis } from "../../server/utils/agent/draft-analysis";
import { createServer } from "node:http";
import { once } from "node:events";
import { createApp, createRouter, toNodeListener } from "h3";
import verificationBudgetEndpoint from "../../server/api/agent/technical-jobs/[id]/verification-budget.post";
import verificationResponses from "../../server/api/agent/technical-jobs/[id]/verification-responses.post";
import responses from "../../server/api/agent/technical-jobs/[id]/responses.post";
import clarify from "../../server/api/agent/clarify-requirements/[id].post";
import { serverSupabaseServiceRole } from "#supabase/server";
import { getCanvaVerifiers } from "../../server/utils/agent/canva";

vi.mock("#supabase/server", () => ({ serverSupabaseServiceRole: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const config = {
  aiProvider: "responses",
  aiModel: "gpt-4.1-2025-04-14",
  aiApiKey: "fake",
  aiBaseUrl: "https://api.openai.com/v1",
};
const chatConfig = { ...config, aiProvider: "chat-completions" };
const input = {
  systemPrompt: "Return JSON",
  instructions: "Update gallery",
  changeOptions: [],
};
function client() {
  const url = process.env.BUDGET_POSTGREST_URL ?? process.env.SUPABASE_URL!;
  expect(["127.0.0.1", "localhost"]).toContain(new URL(url).hostname);
  const transport = fetch;
  return createClient<Database>(
    url,
    process.env.SUPABASE_SERVICE_ROLE_KEY ?? "fake",
    {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: (url, init) => {
          if (!process.env.BUDGET_POSTGREST_URL) return transport(url, init);
          const headers = new Headers(init?.headers);
          headers.delete("authorization");
          return transport(String(url).replace("/rest/v1/", "/"), {
            ...init,
            headers,
          });
        },
      },
    },
  );
}
async function update(db: ReturnType<typeof client>) {
  const id = randomUUID();
  const { error } = await db
    .from("design_requests")
    .insert({
      id,
      canva_user_id: "budget-owner",
      instructions: "Update gallery",
      design_image: "https://example.com/image.png",
      requirements: [],
      ambiguities: [],
      clarifying_questions: [],
    });
  expect(error).toBeNull();
  return id;
}
function provider(
  text = "{}",
  usage: unknown = {
    input_tokens: 1000,
    output_tokens: 100,
    total_tokens: 1100,
    input_tokens_details: { cached_tokens: 500 },
  },
) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl_fake",
      model: config.aiModel,
      service_tier: "default",
      usage: usage && typeof usage === "object" ? {
        prompt_tokens: Reflect.get(usage, "input_tokens"),
        completion_tokens: Reflect.get(usage, "output_tokens"),
        total_tokens: Reflect.get(usage, "total_tokens"),
        prompt_tokens_details: { cached_tokens: Reflect.get(usage, "input_tokens_details")?.cached_tokens },
      } : usage,
      choices: [{ finish_reason: "stop", message: { content: text } }],
    }),
  );
}

it("bounds sequential calls, rejects overlap and foreign owners, and retains unknown holds across clients", async () => {
  vi.stubEnv("AI_DESIGN_BUDGET_USD", "2.17");
  const db = client();
  const id = await update(db);
  const other = await update(db);
  const caps: number[] = [];
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const fake: typeof fetch = async (_url, init) => {
    caps.push(JSON.parse(String(init?.body)).max_completion_tokens);
    entered();
    await gate;
    return provider();
  };
  try {
    const pending = createVerificationModel(
      chatConfig,
      db,
      id,
      "budget-owner",
      "analysis",
      fake,
    ).generate(input);
    await started;
    await expect(
      createVerificationModel(
        chatConfig,
        client(),
        id,
        "budget-owner",
        "analysis",
        fake,
      ).generate(input),
    ).rejects.toMatchObject({ code: "BUDGET_IN_PROGRESS" });
    await expect(
      createVerificationModel(
        chatConfig,
        client(),
        id,
        "foreign-owner",
        "analysis",
        fake,
      ).generate(input),
    ).rejects.toMatchObject({ statusCode: 404 });
    await createVerificationModel(
      chatConfig,
      client(),
      other,
      "budget-owner",
      "analysis",
      async () => provider(),
    ).generate(input);
    release();
    await pending;
    expect(caps).toEqual([8192]);
    const saved = await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" });
    expect(saved).toMatchObject({
      status: "running",
      spent_nano: 2050000,
      reservation: null,
      stages: {
        analysis: {
          input_tokens: 1000,
          cached_tokens: 500,
          output_tokens: 100,
          spent_nano: 2050000,
        },
      },
    });
    expect(
      await callBudgetRpc(db, "settle_budget", {
        p_id: id,
        p_owner: "budget-owner",
        p_request_id: "stale",
        p_input_tokens: 1,
        p_cached_tokens: 0,
        p_output_tokens: 1,
      }),
    ).toMatchObject({ state: "stale" });
    await expect(
      createVerificationModel(
        chatConfig,
        client(),
        id,
        "budget-owner",
        "clarification",
        async (_url, init) => {
          caps.push(JSON.parse(String(init?.body)).max_completion_tokens);
          return provider("{}", null);
        },
      ).generate(input),
    ).rejects.toMatchObject({ code: "BUDGET_STOP" });
    expect(caps).toEqual([8192, 8192]);
    const stopped = await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" });
    expect(stopped).toMatchObject({
      status: "stopped",
      stop_reason: "unknown_usage",
      spent_nano: 2050000,
      reservation: { stage: "clarification", amount_nano: 2160688000 },
    });
    const noCall = vi.fn();
    await expect(
      createVerificationModel(
        chatConfig,
        client(),
        id,
        "budget-owner",
        "analysis",
        noCall,
      ).generate(input),
    ).rejects.toMatchObject({ code: "BUDGET_STOP" });
    expect(noCall).not.toHaveBeenCalled();
  } finally {
    release();
    await db.from("design_requests").delete().in("id", [id, other]);
  }
});

it.each(["success", "stop"])(
  "authenticated clarification %s keeps the same analysis budget and draft history",
  async (outcome) => {
    vi.stubEnv("AI_DESIGN_BUDGET_USD", "5");
    const db = client();
    const id = await update(db);
    const submissionId = randomUUID();
    await reserveAnalysis(db, {
      requestId: id,
      userId: "budget-owner",
      submissionId,
      baseVersion: 0,
      payloadHash: "seed",
      limit: 4,
    });
    const initialText = await createTestModel().generate(input);
    const result = await new VerificationAgent(
      createVerificationModel(chatConfig, db, id, "budget-owner", "analysis", async () =>
        provider(initialText.text),
      ),
    ).run(input);
    const saved = await finishAnalysis(db, {
      requestId: id,
      userId: "budget-owner",
      submissionId,
      analysis: initialDraftAnalysis(result),
      answers: [],
      limit: 4,
    });
    vi.mocked(serverSupabaseServiceRole).mockReturnValue(db);
    vi.spyOn(getCanvaVerifiers("budget-app").user, "verify").mockResolvedValue({
      appId: "budget-app",
      userId: "budget-owner",
      brandId: "test",
    });
    vi.stubGlobal("setHeader", () => {});
    vi.stubGlobal("useRuntimeConfig", () => ({
      ...chatConfig,
      canvaAppId: "budget-app",
      canvaAllowedUserIds: "budget-owner",
      maxAnalyzeAttempts: 4,
    }));
    vi.stubEnv("AI_DESIGN_BUDGET_USD", outcome === "stop" ? "0.01" : "5");
    const transport = fetch;
    vi.stubGlobal(
      "fetch",
      async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(url) !== "https://api.openai.com/v1/chat/completions")
          return transport(url, init);
        const payload = JSON.parse(String(init?.body));
        const data = JSON.parse(payload.messages[1].content[0].text);
        const text = await createTestModel().generate({
          ...input,
          draft: data.design_draft,
          answers: data.user_answers,
        });
        return provider(text.text);
      },
    );
    const app = createApp();
    app.use(createRouter().post("/clarify/:id", clarify));
    const server = createServer(toNodeListener(app));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing test server");
    try {
      const response = await fetch(
        `http://127.0.0.1:${address.port}/clarify/${id}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer fake.user.token",
          },
          body: JSON.stringify({
            submission_id: randomUUID(),
            draft_version: 1,
            answers: saved.draft!.clarifying_questions.map((q) => ({
              question_id: q.id,
              answer: "/gallery",
            })),
          }),
        },
      );
      const reloaded = await getRequestWithDraft(client(), id, "budget-owner");
      if (outcome === "stop") {
        expect(response.status).toBe(422);
        expect(await response.json()).toMatchObject({
          statusMessage: expect.stringContaining("Contact the developer"),
          data: { code: "BUDGET_STOP" },
        });
        expect(reloaded.budget_status).toBe("stopped");
        expect(reloaded.draft).toEqual(saved.draft);
      } else {
        expect(response.status).toBe(200);
        expect(reloaded.draft_version).toBe(2);
        expect(
          await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" }),
        ).toMatchObject({
          spent_nano: 4100000,
          reservation: null,
          stages: {
            analysis: { spent_nano: 2050000 },
            clarification: { spent_nano: 2050000 },
          },
        });
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.from("design_requests").delete().eq("id", id);
    }
  },
);

it("settles exact exhaustion and authoritative incomplete output without another inference", async () => {
  vi.stubEnv("AI_DESIGN_BUDGET_USD", "2.160688");
  const db = client();
  const id = await update(db);
  try {
    await expect(
      createVerificationModel(
        chatConfig,
        db,
        id,
        "budget-owner",
        "analysis",
        async () => {
          const result = await provider("{}", {
            input_tokens: 1047576,
            output_tokens: 8192,
            total_tokens: 1055768,
            input_tokens_details: { cached_tokens: 0 },
          }).json();
          return new Response(
            JSON.stringify({ ...result, choices: [{ ...result.choices[0], finish_reason: "length" }] }),
          );
        },
      ).generate(input),
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(
      await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" }),
    ).toMatchObject({ spent_nano: 2160688000, reservation: null });
    const fake = vi.fn();
    await expect(
      createVerificationModel(
        chatConfig,
        client(),
        id,
        "budget-owner",
        "clarification",
        fake,
      ).generate(input),
    ).rejects.toMatchObject({ code: "BUDGET_STOP" });
    expect(fake).not.toHaveBeenCalled();
    expect(
      await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" }),
    ).toMatchObject({ status: "stopped", stop_reason: "insufficient_funds" });
  } finally {
    await db.from("design_requests").delete().eq("id", id);
  }
});

it.each([
  ["5xx", async () => new Response("upstream failed", { status: 503 })],
  [
    "redirect",
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://untrusted.test" },
      }),
  ],
  [
    "disconnect",
    async () => {
      throw new TypeError("connection lost");
    },
  ],
  ["malformed usage", async () => provider("{}", { input_tokens: -1 })],
  [
    "out-of-bound usage",
    async () =>
      provider("{}", {
        input_tokens: 1047577,
        output_tokens: 1,
        total_tokens: 1047578,
        input_tokens_details: { cached_tokens: 0 },
      }),
  ],
] as const)(
  "retains the full hold after %s and never retries inference",
  async (_name, fake) => {
    vi.stubEnv("AI_DESIGN_BUDGET_USD", "5");
    const db = client();
    const id = await update(db);
    const inference = vi.fn(fake);
    try {
      await expect(
        createVerificationModel(
          chatConfig,
          db,
          id,
          "budget-owner",
          "analysis",
          inference,
        ).generate(input),
      ).rejects.toMatchObject({ code: "BUDGET_STOP" });
      expect(inference).toHaveBeenCalledTimes(1);
      expect(
        await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" }),
      ).toMatchObject({
        status: "stopped",
        spent_nano: 0,
        reservation: { amount_nano: 2160688000 },
      });
      await expect(
        createVerificationModel(chatConfig, db, id, "budget-owner", "clarification", inference).generate(input),
      ).rejects.toMatchObject({ code: "BUDGET_STOP" });
      expect(inference).toHaveBeenCalledTimes(1);
    } finally {
      await db.from("design_requests").delete().eq("id", id);
    }
  },
);

it.each(["", "0", "-1", "NaN", "0.0000000001"])(
  "invalid allowance %s stops before inference",
  async (value) => {
    vi.stubEnv("AI_DESIGN_BUDGET_USD", value);
    const db = client();
    const id = await update(db);
    const fake = vi.fn();
    try {
      await expect(
        createVerificationModel(
          chatConfig,
          db,
          id,
          "budget-owner",
          "analysis",
          fake,
        ).generate(input),
      ).rejects.toMatchObject({ code: "BUDGET_STOP" });
      expect(fake).not.toHaveBeenCalled();
      expect(
        await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" }),
      ).toMatchObject({
        status: "stopped",
        stop_reason: "invalid_configuration",
        reservation: null,
      });
    } finally {
      await db.from("design_requests").delete().eq("id", id);
    }
  },
);

it("unknown model pricing stops the owned update before inference", async () => {
  vi.stubEnv("AI_DESIGN_BUDGET_USD", "5");
  const db = client();
  const id = await update(db);
  const fake = vi.fn();
  try {
    await expect(
      createVerificationModel(
        { ...chatConfig, aiModel: "unknown" },
        db,
        id,
        "budget-owner",
        "analysis",
        fake,
      ).generate(input),
    ).rejects.toMatchObject({ code: "BUDGET_STOP" });
    expect(fake).not.toHaveBeenCalled();
    expect(
      await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" }),
    ).toMatchObject({
      status: "stopped",
      stop_reason: "unsupported_provider",
      reservation: null,
    });
  } finally {
    await db.from("design_requests").delete().eq("id", id);
  }
});


it.each(["short", "long"])("Implementation %s context settles on the original analysis balance", async (context) => {
  vi.stubEnv("AI_DESIGN_BUDGET_USD", "6");
  const db = client();
  const id = await update(db);
  try {
    await createVerificationModel(chatConfig, db, id, "budget-owner", "analysis", async () => provider()).generate(input);
    await implementationJob(db, id);
    const inference: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("gpt-5.4");
      expect(body.max_output_tokens).toBe(8192);
      expect(body.service_tier).toBe("default");
      return new Response('data: ' + JSON.stringify({ type: "response.completed", response: {
        id: "resp_worker", model: "gpt-5.4", service_tier: "default", status: "completed",
        usage: context === "short" ? { input_tokens: 1000, output_tokens: 100, total_tokens: 1100, input_tokens_details: { cached_tokens: 500 } } : { input_tokens: 300000, output_tokens: 100, total_tokens: 300100, input_tokens_details: { cached_tokens: 100000 } },
      } }) + '\n\n', { headers: { "content-type": "text/event-stream" } });
    };
    await budgetResponse({ ...config, aiModel: "gpt-5.4" }, db, id, "budget-owner", "implementation", {
      model: "gpt-5.4", input: [], stream: true, tools: [{ type: "function", name: "shell", parameters: {} }],
    }, inference);
    expect(await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" })).toMatchObject({
      spent_nano: context === "short" ? 4925000 : 1054300000, reservation: null, stages: { implementation: { spent_nano: context === "short" ? 2875000 : 1052250000 } },
    });
    if (context === "long") return;
    await expect(budgetResponse({ ...config, aiModel: "gpt-5.4" }, db, id, "budget-owner", "implementation", {
      model: "gpt-5.4", input: [], stream: true,
    }, async () => new Response('data: {"type":"response.created"}\n\n'))).rejects.toMatchObject({ code: "BUDGET_STOP" });
    expect(await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" })).toMatchObject({
      status: "stopped", reservation: { stage: "implementation", model: "gpt-5.4" },
    });
  } finally { await db.from("design_requests").delete().eq("id", id); }
});

it.each(process.env.BUDGET_CLI_PROXY ? ["http", "cli", "compact", "missing", "failed", "truncated", "drop", "state", "overlap", "hosted-tool", "forged-update", "alternate-provider"] : ["http", "missing", "failed", "truncated", "state", "overlap", "hosted-tool", "forged-update", "alternate-provider"])("scoped worker %s binds its job and gates completion on durable usage", async (mode) => {
  const { authorizeWorker, workerBudget } = await import("../../server/services/design-worker-budget.service");
  const { finishTechnicalDesignJob } = await import("../../server/services/technical-design-jobs.service");
  vi.stubEnv("AI_DESIGN_BUDGET_USD", "6");
  vi.stubEnv("AI_DESIGN_WORKER_SECRET", "test-only-worker-secret-at-least-32-bytes");
  const db = client();
  const id = await update(db);
  const run = { runId: "44", runAttempt: 1 };
  let server: ReturnType<typeof createServer> | undefined;
  try {
    const job = await implementationJob(db, id, run);
    const token = (await authorizeWorker(db, job!.id, run)).token;
    await expect(authorizeWorker(db, job!.id, { ...run, runId: "45" })).rejects.toMatchObject({ statusCode: 403 });
    vi.mocked(serverSupabaseServiceRole).mockReturnValue(db);
    vi.stubGlobal("setHeader", () => {});
    vi.stubGlobal("useRuntimeConfig", () => config);
    const transport = fetch;
    let calls = 0;
    const kinds: string[] = [];
    let release!: () => void;
    let entered!: () => void;
    const active = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(url) !== "https://api.openai.com/v1/responses") return transport(url, init);
      calls++;
      if (mode === "overlap") { entered(); await gate; }
      const payload = JSON.parse(String(init?.body));
      if (mode === "failed") return new Response("Controlled failure", { status: 503 });
      if (mode === "drop" || mode === "truncated") return new Response('data: {"type":"response.created","response":{"id":"resp_worker"}}\n\n');
      const event = (type: string, data: object) => 'data: ' + JSON.stringify({ type, ...data }) + '\n\n';
      const prefix = mode === "http" || mode === "missing" ? "" : event("response.created", { response: { id: `resp_${calls}` } }) + event("response.output_item.done", { item: calls === 1 ? {
        type: "function_call", call_id: "call_1", name: "get_goal", arguments: "{}",
      } : { type: "message", role: "assistant", id: `msg_${calls}`, content: [{ type: "output_text", text: "Complete" }] } });
      if (payload.client_metadata?.["x-codex-turn-metadata"]) kinds.push(JSON.parse(payload.client_metadata["x-codex-turn-metadata"]).request_kind);
      return new Response(prefix + 'data: ' + JSON.stringify({ type: "response.completed", response: {
        id: `resp_${calls}`, model: "gpt-5.4", service_tier: "default", status: "completed",
        ...(mode === "missing" ? {} : { usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } } }),
      } }) + '\n\n');
    });
    const app = createApp();
    app.use(createRouter().post("/jobs/:id/responses", responses));
    server = createServer(toNodeListener(app)); server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address() as { port: number };
    const send = (jobId = job!.id, body = { model: "gpt-5.4", input: [], stream: true }) => transport(`http://127.0.0.1:${address.port}/jobs/${jobId}/responses`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(mode === "state" ? { ...body, input: [{ type: "item_reference", id: "unresolved" }] } : mode === "hosted-tool" ? { ...body, tools: [{ type: "web_search" }, { type: "image_generation" }, { type: "mcp", server_url: "https://controlled.invalid" }] } : mode === "forged-update" ? { ...body, update_id: randomUUID(), stage: "analysis" } : mode === "alternate-provider" ? { ...body, model: "foreign-model", base_url: "https://controlled.invalid" } : body),
    });
    expect((await send(randomUUID())).status).toBe(401);
    const before = await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" });
    if (mode === "overlap") {
      const pending = send();
      await active;
      try {
        expect((await send()).status).toBe(409);
        await expect(authorizeWorker(db, job.id, run)).rejects.toMatchObject({ code: "BUDGET_IN_PROGRESS" });
        expect(await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" })).toMatchObject({ status: "running", reservation: { stage: "implementation" } });
      } finally { release(); }
      expect((await pending).status).toBe(200);
    } else if (["cli", "compact", "drop"].includes(mode)) {
      const { runBudgetCli } = await import("../helpers/design-budget-cli.mjs");
      const result = await runBudgetCli(`http://127.0.0.1:${address.port}/jobs/${job.id}/responses`, token, mode === "compact");
      if (mode !== "drop") expect(result.code, result.stderr).toBe(0);
    } else expect((await send()).status).toBe(["missing", "failed", "truncated", "state", "hosted-tool", "forged-update", "alternate-provider"].includes(mode) ? 422 : 200);
    if (["missing", "failed", "truncated", "drop", "state", "hosted-tool", "forged-update", "alternate-provider"].includes(mode)) {
      const attempted = await db.rpc("finish_technical_design_job", { p_job_id: job.id, p_run_id: run.runId, p_run_attempt: 1 });
      expect(attempted.data).toBe(false);
      await expect(finishTechnicalDesignJob(db, job.id, run)).rejects.toMatchObject({ code: "BUDGET_STOP" });
      expect(await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" })).toMatchObject({ status: "stopped", reservation: ["state", "hosted-tool", "forged-update", "alternate-provider"].includes(mode) ? null : { stage: "implementation" } });
      const stopped = await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" });
      if (["missing", "failed", "truncated", "drop"].includes(mode)) {
        expect(stopped).toMatchObject({ stop_reason: "unknown_usage", spent_nano: before.spent_nano });
        expect(stopped.stages).toEqual(before.stages);
      }
      expect((await send()).status).toBe(422);
      await expect(authorizeWorker(db, job.id, run)).rejects.toMatchObject({ code: "BUDGET_STOP" });
      expect(await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: "budget-owner" })).toEqual(stopped);
      expect(calls).toBe(["state", "hosted-tool", "forged-update", "alternate-provider"].includes(mode) ? 0 : 1);
    } else {
      expect(calls).toBeGreaterThanOrEqual(["http", "overlap"].includes(mode) ? 1 : 2);
      if (mode === "compact") expect(kinds).toContain("compaction");
      await workerBudget(db, job.id, run, true);
      await finishTechnicalDesignJob(db, job.id, run);
      await finishTechnicalDesignJob(db, job.id, run);
      expect((await send()).status).toBe(403);
    }
  } finally {
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await db.from("design_requests").delete().eq("id", id);
  }
});

async function implementationJob(db: ReturnType<typeof client>, id: string, run = { runId: "44", runAttempt: 1 }) {
    const submissionId = randomUUID();
    await reserveAnalysis(db, { requestId: id, userId: "budget-owner", submissionId, baseVersion: 0, payloadHash: "worker", limit: 4 });
    await finishAnalysis(db, { requestId: id, userId: "budget-owner", submissionId, baseVersion: 0,
      analysis: { response: "Approved", plan: { steps: [{ id: "step-1", action: "Make gallery blue", target: "/gallery" }] }, requirements: ["Make gallery blue"], ambiguities: [], clarifying_questions: [], ready: true }, answers: [], limit: 4 });
    const { reserveTechnicalDesignJob, claimTechnicalDesignJob } = await import("../../server/services/technical-design-jobs.service");
    const { job } = await reserveTechnicalDesignJob(db, { requestId: id, userId: "budget-owner", repositorySha: "a".repeat(40), model: "gpt-5.4", promptVersion: "image-implementation-v1" });
    expect((await claimTechnicalDesignJob(db, job.id, run)).claimed).toBe(true);
    return job;
}

it('independent review and repair workers settle the original balance and cannot reuse completed scopes', async () => {
  vi.stubEnv('AI_DESIGN_BUDGET_USD', '6');
  vi.stubEnv('AI_DESIGN_WORKER_SECRET', 'test-only-worker-secret-at-least-32-bytes');
  const db = client();
  const id = await update(db);
  let server: ReturnType<typeof createServer> | undefined;
  try {
    const job = await implementationJob(db, id);
    await createVerificationModel(chatConfig, db, id, 'budget-owner', 'analysis', async () => provider()).generate(input);
    await createVerificationModel(chatConfig, db, id, 'budget-owner', 'clarification', async () => provider()).generate(input);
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
    await budgetResponse({ ...config, aiModel: 'gpt-5.4' }, db, id, 'budget-owner', 'implementation', { model: 'gpt-5.4', input: [] });
    vi.mocked(serverSupabaseServiceRole).mockReturnValue(db);
    vi.stubGlobal('setHeader', () => {});
    vi.stubGlobal('useRuntimeConfig', () => ({ ...config, planningGithubToken: 'fake', planningRepository: 'owner/project', planningRepositoryId: '123', planningWorkflowRef: 'trusted', planningSourceRef: 'master', planningBackendUrl: 'https://backend.test', planningCodexModel: 'gpt-5.4' }));
    server = createServer(toNodeListener(createApp().use(createRouter().post('/jobs/:id/responses', verificationResponses).post('/jobs/:id/budget', verificationBudgetEndpoint))));
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const send = (token: string, jobId = job.id) => transport(`http://127.0.0.1:${(server!.address() as { port: number }).port}/jobs/${jobId}/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5.4', input: [] }),
    });
    for (const [runId, stage] of [['45', 'verification'], ['45', 'repair'], ['46', 'verification']] as const) {
      const scope = { runId, runAttempt: 1, stage, head: 'a'.repeat(40), contextRunId: '44', prNumber: 7 };
      const identity = await new SignJWT({ sub: 'repo:owner/project:ref:refs/heads/trusted', repository: 'owner/project', repository_id: '123', ref: 'refs/heads/trusted', workflow_ref: 'owner/project/.github/workflows/verify-design-pr.yml@refs/heads/trusted', event_name: 'workflow_dispatch', runner_environment: 'github-hosted', run_id: runId, run_attempt: '1' })
        .setProtectedHeader({ alg: 'RS256', kid: 'review-test' }).setIssuedAt().setExpirationTime('5m').setIssuer('https://token.actions.githubusercontent.com').setAudience('https://backend.test/technical-design-jobs').sign(privateKey);
      const budgetRequest = (action: string, extra = {}) => transport(`http://127.0.0.1:${(server!.address() as { port: number }).port}/jobs/${job.id}/budget`, { method: 'POST', headers: { authorization: `Bearer ${identity}`, 'content-type': 'application/json' }, body: JSON.stringify({ action, stage, head: scope.head, contextRunId: '44', prNumber: 7, ...extra }) });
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
    expect(await callBudgetRpc(db, "inspect_budget", { p_id: id, p_owner: 'budget-owner' })).toMatchObject({ status: 'running', reservation: null, spent_nano: 4500000, stages: { analysis: { spent_nano: 2050000 }, clarification: { spent_nano: 2050000 }, implementation: { spent_nano: 100000 }, verification: { spent_nano: 200000 }, repair: { spent_nano: 100000 } } });
  } finally {
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await db.from('design_requests').delete().eq('id', id);
  }
});

it.each(['missing', 'no-call', 'exhausted', 'repair-exhausted', 'overlap', 'rerun-no-call'] as const)('review/repair %s stops truthfully without resetting or forwarding unauthorized work', async mode => {
  const { authorizeVerification, verificationBudget } = await import('../../server/services/design-worker-budget.service');
  vi.stubEnv('AI_DESIGN_BUDGET_USD', '6');
  vi.stubEnv('AI_DESIGN_WORKER_SECRET', 'test-only-worker-secret-at-least-32-bytes');
  const db = client(); const id = await update(db);
  let server: ReturnType<typeof createServer> | undefined;
  try {
    const job = await implementationJob(db, id);
    const transport = fetch;
    let calls = 0; let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const active = new Promise<void>(resolve => { entered = resolve; });
    vi.stubGlobal('fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(url) !== 'https://api.openai.com/v1/responses') return transport(url, init);
      calls++; if (mode === 'overlap' && calls === 2) { entered(); await gate; }
      return new Response(JSON.stringify({ id: 'resp_review', model: 'gpt-5.4', service_tier: 'default', status: 'completed',
        ...(mode === 'missing' && calls > 1 ? {} : { usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } } }) }));
    });
    await budgetResponse({ ...config, aiModel: 'gpt-5.4' }, db, id, 'budget-owner', 'implementation', { model: 'gpt-5.4', input: [] });
    vi.mocked(serverSupabaseServiceRole).mockReturnValue(db); vi.stubGlobal('setHeader', () => {}); vi.stubGlobal('useRuntimeConfig', () => config);
    server = createServer(toNodeListener(createApp().use(createRouter().post('/jobs/:id/responses', verificationResponses))));
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const scope = { runId: '45', runAttempt: 1, stage: 'verification' as 'verification' | 'repair', head: 'a'.repeat(40), contextRunId: '44', prNumber: 7 };
    const send = (token: string) => transport(`http://127.0.0.1:${(server!.address() as { port: number }).port}/jobs/${job.id}/responses`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5.4', input: [] }) });
    if (mode === 'exhausted') {
      vi.stubEnv('AI_DESIGN_BUDGET_USD', '5.2504');
      await expect(authorizeVerification(db, job.id, scope)).rejects.toMatchObject({ code: 'BUDGET_STOP' });
    } else {
      let { token } = await authorizeVerification(db, job.id, scope);
      if (mode === 'overlap') {
        const pending = send(token); await active;
        try {
          expect((await send(token)).status).toBe(409);
          await expect(authorizeVerification(db, job.id, scope)).rejects.toMatchObject({ code: 'BUDGET_IN_PROGRESS' });
          expect(await callBudgetRpc(db, "inspect_budget", { p_id: id, p_owner: 'budget-owner' })).toMatchObject({ status: 'running', reservation: { stage: 'verification' } });
        } finally { release(); }
        expect((await pending).status).toBe(200);
        await verificationBudget(db, job.id, scope, 'complete');
        expect(calls).toBe(2); return;
      }
      if (mode !== 'no-call') expect((await send(token)).status).toBe(mode === 'missing' ? 422 : 200);
      if (mode === 'repair-exhausted' || mode === 'rerun-no-call') {
        await verificationBudget(db, job.id, scope, 'complete');
        if (mode === 'repair-exhausted') {
          scope.stage = 'repair'; vi.stubEnv('AI_DESIGN_BUDGET_USD', '5.2505');
          await expect(authorizeVerification(db, job.id, scope)).rejects.toMatchObject({ code: 'BUDGET_STOP' });
        } else {
          scope.runId = '46'; ({ token } = await authorizeVerification(db, job.id, scope));
          await expect(verificationBudget(db, job.id, scope, 'complete')).rejects.toMatchObject({ code: 'BUDGET_STOP' });
        }
      } else await expect(verificationBudget(db, job.id, scope, 'complete')).rejects.toMatchObject({ code: 'BUDGET_STOP' });
      expect((await send(token)).status).toBe(422);
    }
    expect(calls).toBe(['missing', 'repair-exhausted', 'rerun-no-call'].includes(mode) ? 2 : 1);
    expect(await callBudgetRpc(db, "inspect_budget", { p_id: id, p_owner: 'budget-owner' })).toMatchObject({ status: 'stopped', reservation: mode === 'missing' ? { stage: 'verification' } : null });
    expect((await getRequestWithDraft(db, id, 'budget-owner')).budget_status).toBe('stopped');
    await expect(authorizeVerification(db, job.id, { ...scope, runId: '47', stage: 'repair' })).rejects.toMatchObject({ code: 'BUDGET_STOP' });
  } finally {
    server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await db.from('design_requests').delete().eq('id', id);
  }
});

it.each(['reserved', 'forwarded'])('a SIGKILL after %s retains the hold across a new process and stages', async mode => {
  const { fork } = await import('node:child_process');
  const db = client(); const id = await update(db);
  let forwarded!: () => void;
  const sent = new Promise<void>(resolve => { forwarded = resolve; });
  let calls = 0;
  const upstream = createServer((_req, res) => { calls++; forwarded(); res.end('{}'); });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const child = fork('tests/helpers/design-budget-crash.ts', [process.env.BUDGET_POSTGREST_URL ?? process.env.SUPABASE_URL!, id, mode, url], {
    execArgv: ['--import', 'tsx'], env: { PATH: process.env.PATH, AI_DESIGN_BUDGET_USD: '6', BUDGET_POSTGREST_URL: process.env.BUDGET_POSTGREST_URL, SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY }, silent: true,
  });
  let errors = ''; child.stderr?.on('data', chunk => { errors += chunk; });
  try {
    await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw new Error(errors); })]);
    if (mode === 'forwarded') await sent;
    const killed = once(child, 'exit'); child.kill('SIGKILL'); await killed;
    expect(calls).toBe(mode === 'forwarded' ? 1 : 0);
    const held = await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: 'budget-owner' });
    expect(held).toMatchObject({ spent_nano: 0, reservation: { stage: 'analysis', amount_nano: 2160688000 } });
    vi.stubEnv('AI_DESIGN_BUDGET_USD', '6');
    const fake = vi.fn(async () => provider());
    await expect(createVerificationModel(chatConfig, client(), id, 'budget-owner', 'clarification', fake).generate(input)).rejects.toMatchObject({ code: 'BUDGET_IN_PROGRESS' });
    expect(fake).not.toHaveBeenCalled();
    expect(await callBudgetRpc(client(), "settle_budget", {
    p_id: id,
    p_owner: 'budget-owner',
    p_request_id: 'foreign',
    p_input_tokens: 1,
    p_cached_tokens: 0,
    p_output_tokens: 1,
  })).toMatchObject({ state: 'stale' });
    expect((await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: 'budget-owner' })).reservation).toEqual(held.reservation);
  } finally {
    child.kill('SIGKILL'); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
    await db.from('design_requests').delete().eq('id', id);
  }
});


it.each(['identity', 'status', 'error', 'empty-id', 'cached-overflow', 'response-id', 'event-name', 'after-terminal'])('retains uncertain usage for inconsistent %s responses', async mode => {
  vi.stubEnv('AI_DESIGN_BUDGET_USD', '6');
  const db = client(); const id = await update(db);
  const result = { id: mode === 'empty-id' ? '' : 'resp_final', model: config.aiModel, service_tier: 'default', status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: mode === 'cached-overflow' ? 11 : 0 } } };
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
    await expect(budgetResponse(config, db, id, 'budget-owner', 'analysis', { model: config.aiModel, input: [], stream }, fake)).rejects.toMatchObject({ code: 'BUDGET_STOP' });
    expect(await callBudgetRpc(db, "inspect_budget", { p_id: id, p_owner: 'budget-owner' })).toMatchObject({ status: 'stopped', spent_nano: 0, reservation: { stage: 'analysis' } });
    expect(fake).toHaveBeenCalledTimes(1);
  } finally { await db.from('design_requests').delete().eq('id', id); }
});

it('reserves image billing separately from the text context ceiling before forwarding', async () => {
  vi.stubEnv('AI_DESIGN_BUDGET_USD', '6');
  const db = client(); const id = await update(db);
  try {
    await budgetResponse({ ...config, aiModel: 'gpt-5.4' }, db, id, 'budget-owner', 'analysis', {
      model: 'gpt-5.4', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,ZmFrZQ==', detail: 'original' }] }],
    }, async () => {
      expect(await callBudgetRpc(client(), "inspect_budget", { p_id: id, p_owner: 'budget-owner' })).toMatchObject({ reservation: { amount_nano: 5494325000 } });
      return Response.json({ id: 'resp_image', model: 'gpt-5.4', service_tier: 'default', status: 'completed', usage: { input_tokens: 12001, output_tokens: 5, total_tokens: 12006, input_tokens_details: { cached_tokens: 0 } } });
    });
    expect(await callBudgetRpc(db, "inspect_budget", { p_id: id, p_owner: 'budget-owner' })).toMatchObject({ status: 'running', reservation: null, spent_nano: 30077500 });
  } finally { await db.from('design_requests').delete().eq('id', id); }
});


it("settles namespaced local tools against the durable allowance", async () => {
  vi.stubEnv("AI_DESIGN_BUDGET_USD", "3");
  const db = client();
  const id = await update(db);
  try {
    await budgetResponse(config, db, id, "budget-owner", "analysis", {
      model: config.aiModel, input: [],
      tools: [{ type: "namespace", name: "local", tools: [{ type: "function", name: "inspect", parameters: {} }] }],
    }, async () => Response.json({ id: "resp_namespace", model: config.aiModel, service_tier: "default", status: "completed", usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100, input_tokens_details: { cached_tokens: 500 } } }));
    expect(await callBudgetRpc(db, "inspect_budget", { p_id: id, p_owner: "budget-owner" })).toMatchObject({
      status: "running", reservation: null, stages: { analysis: { input_tokens: 1000, output_tokens: 100 } },
    });
  } finally { await db.from("design_requests").delete().eq("id", id); }
});
