import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { inspectBudget, reserveBudget, settleBudget } from "../../../server/services/agent/budget/budget.service";
import {
  getRequestWithDraft,
  reserveAnalysis,
  finishAnalysis,
} from "../../../server/services/agent/requirements/design-drafts.service";
import { createTestModel } from "../../../server/utils/agent/models/test-model";
import { VerificationAgent } from "../../../server/utils/agent/requirements/verification-agent";
import { initialDraftAnalysis } from "../../../server/utils/agent/requirements/draft-analysis";
import { createServer } from "node:http";
import { once } from "node:events";
import { createApp, createRouter, toNodeListener } from "h3";
import clarify from "../../../server/api/agent/clarify-requirements/[id].post";
import { serverSupabaseServiceRole } from "#supabase/server";
import { getCanvaVerifiers } from "../../../server/utils/agent/canva/canva";

import {
  chatConfig,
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
const chatReservation = chatConfig.aiInputTokenBound + chatConfig.aiMaxOutputTokens;
const chatTokens = usage.input_tokens + usage.output_tokens;

function chatResponse(text: string) {
  return Response.json({
    id: "chatcmpl_fake",
    model: chatConfig.aiModel,
    service_tier: "default",
    usage: { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: chatTokens, prompt_tokens_details: { cached_tokens: usage.cached_tokens } },
    choices: [{ finish_reason: "stop", message: { content: text } }],
  });
}

it("rejects overlapping inference before forwarding it", async () => {
  vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", "2000000");
  const db = localDb();
  const id = await createDesignRequest(db);
  let release!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const untilReleased = new Promise<void>((resolve) => { release = resolve; });
  const slowCall = vi.fn(async () => {
    markStarted();
    await untilReleased;
    return success(modelInput, "");
  });
  const firstCall = chatModel(db, id, "analysis", slowCall).generate(modelInput);
  try {
    await Promise.race([started, firstCall]);
    await expect(
      chatModel(localDb(), id, "analysis", slowCall).generate(modelInput),
    ).rejects.toMatchObject({ code: "BUDGET_IN_PROGRESS" });
    expect(slowCall).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await firstCall;
    await db.from("design_requests").delete().eq("id", id);
  }
});

it("keeps a reservation scoped to its design update, owner and inference call", async () => {
  const db = localDb();
  const id = await createDesignRequest(db);
  const otherRequestId = await createDesignRequest(db);
  const args = {
    p_id: id,
    p_owner: owner,
    p_request_id: "active-request",
    p_stage: "analysis",
    p_allowance: 10000,
    p_input_bound: 1000,
    p_max_output_tokens: 100,
  };
  try {
    expect(await reserveBudget(db, args)).toMatchObject({ state: "reserved" });
    await expect(reserveBudget(localDb(), { ...args, p_owner: "foreign-owner" })).rejects.toMatchObject({ statusCode: 404 });
    expect(await reserveBudget(localDb(), { ...args, p_id: otherRequestId })).toMatchObject({ state: "reserved" });
    expect(await settleBudget(localDb(), {
      p_id: id, p_owner: owner, p_request_id: "wrong-request",
      p_input_tokens: 1, p_cached_tokens: 0, p_output_tokens: 1,
    })).toMatchObject({ state: "stale" });
    expect(await inspectBudget(localDb(), { p_id: id, p_owner: owner })).toMatchObject({
      spent_tokens: 0,
      reservation: { stage: "analysis", amount_tokens: args.p_input_bound + args.p_max_output_tokens },
    });
  } finally {
    await db.from("design_requests").delete().in("id", [id, otherRequestId]);
  }
});

it.each(["success", "stop"])(
  "authenticated clarification %s keeps the same analysis budget and draft history",
  async (outcome) => {
    vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", outcome === "stop" ? String(chatReservation) : "2000000");
    const db = localDb();
    const id = await createDesignRequest(db);
    const submissionId = randomUUID();
    await reserveAnalysis(db, {
      requestId: id,
      userId: owner,
      submissionId,
      baseVersion: 0,
      payloadHash: "seed",
      limit: 4,
    });
    const { text: initialText } = await createTestModel()(modelInput);
    const result = await new VerificationAgent(
      chatModel(db, id, "analysis", async () => ({ usage, text: initialText })),
    ).run(modelInput);
    const saved = await finishAnalysis(db, {
      requestId: id,
      userId: owner,
      submissionId,
      analysis: initialDraftAnalysis(result),
      answers: [],
      limit: 4,
    });
    vi.mocked(serverSupabaseServiceRole).mockReturnValue(db);
    vi.spyOn(getCanvaVerifiers("budget-app").user, "verify").mockResolvedValue({
      appId: "budget-app",
      userId: owner,
      brandId: "test",
    });
    vi.stubGlobal("setHeader", () => {});
    vi.stubGlobal("useRuntimeConfig", () => ({
      ...chatConfig,
      canvaAppId: "budget-app",
      canvaAllowedUserIds: owner,
    }));
    const transport = fetch;
    vi.stubGlobal(
      "fetch",
      async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(url) !== "https://api.openai.com/v1/chat/completions")
          return transport(url, init);
        const payload = JSON.parse(String(init?.body));
        const data = JSON.parse(payload.messages[1].content[0].text);
        const { text } = await createTestModel()({
          ...modelInput,
          draft: data.design_draft,
          answers: data.user_answers,
        });
        return chatResponse(text);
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
      const reloaded = await getRequestWithDraft(localDb(), id, owner);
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
          await inspectBudget(localDb(), { p_id: id, p_owner: owner }),
        ).toMatchObject({
          spent_tokens: chatTokens * 2,
          reservation: null,
          stages: {
            analysis: { spent_tokens: chatTokens },
            clarification: { spent_tokens: chatTokens },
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

it("spends the whole allowance on incomplete output, then stops the next call", async () => {
  vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", String(chatReservation));
  const db = localDb();
  const id = await createDesignRequest(db);
  try {
    // Incomplete output: usage is known but there is no text.
    await expect(
      chatModel(db, id, "analysis", async () => ({
        usage: { input_tokens: chatConfig.aiInputTokenBound, output_tokens: chatConfig.aiMaxOutputTokens, cached_tokens: 0 },
      })).generate(modelInput),
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(
      await inspectBudget(localDb(), { p_id: id, p_owner: owner }),
    ).toMatchObject({ spent_tokens: chatReservation, reservation: null });
    const neverCalled = vi.fn();
    await expect(
      chatModel(localDb(), id, "clarification", neverCalled).generate(modelInput),
    ).rejects.toMatchObject({ code: "BUDGET_STOP" });
    expect(neverCalled).not.toHaveBeenCalled();
    expect(
      await inspectBudget(localDb(), { p_id: id, p_owner: owner }),
    ).toMatchObject({ status: "stopped", stop_reason: "insufficient_tokens" });
  } finally {
    await db.from("design_requests").delete().eq("id", id);
  }
});

it("stops a call whose reservation would exceed the remaining allowance", async () => {
  // Enough for the first call, but the second reservation needs more than what is left.
  vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", String(chatReservation + chatTokens - 1));
  const db = localDb();
  const id = await createDesignRequest(db);
  try {
    await chatModel(db, id, "analysis", success).generate(modelInput);
    const neverCalled = vi.fn();
    await expect(
      chatModel(db, id, "clarification", neverCalled).generate(modelInput),
    ).rejects.toMatchObject({ code: "BUDGET_STOP" });
    expect(neverCalled).not.toHaveBeenCalled();
    expect(
      await inspectBudget(localDb(), { p_id: id, p_owner: owner }),
    ).toMatchObject({
      status: "stopped",
      stop_reason: "insufficient_tokens",
      spent_tokens: chatTokens,
      reservation: null,
    });
  } finally {
    await db.from("design_requests").delete().eq("id", id);
  }
});

it.each([
  [
    "unknown usage",
    async () => {
      throw new Error("connection lost");
    },
  ],
  [
    "out-of-bound usage",
    async () => ({ usage: { input_tokens: chatConfig.aiInputTokenBound + 1, output_tokens: 1, cached_tokens: 0 }, text: "{}" }),
  ],
] as const)(
  "retains the full hold after %s and never retries inference",
  async (_name, call) => {
    vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", "2000000");
    const db = localDb();
    const id = await createDesignRequest(db);
    const modelCall = vi.fn(call);
    try {
      await expect(
        chatModel(db, id, "analysis", modelCall).generate(modelInput),
      ).rejects.toMatchObject({ code: "BUDGET_STOP" });
      expect(modelCall).toHaveBeenCalledTimes(1);
      expect(
        await inspectBudget(localDb(), { p_id: id, p_owner: owner }),
      ).toMatchObject({
        status: "stopped",
        spent_tokens: 0,
        reservation: { amount_tokens: chatReservation },
      });
      await expect(
        chatModel(db, id, "clarification", modelCall).generate(modelInput),
      ).rejects.toMatchObject({ code: "BUDGET_STOP" });
      expect(modelCall).toHaveBeenCalledTimes(1);
    } finally {
      await db.from("design_requests").delete().eq("id", id);
    }
  },
);

it.each(["", "0", "-1", "NaN", "0.0000000001"])(
  "invalid allowance %s stops before inference",
  async (value) => {
    vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", value);
    const db = localDb();
    const id = await createDesignRequest(db);
    const neverCalled = vi.fn();
    try {
      await expect(
        chatModel(db, id, "analysis", neverCalled).generate(modelInput),
      ).rejects.toMatchObject({ code: "BUDGET_STOP" });
      expect(neverCalled).not.toHaveBeenCalled();
      expect(
        await inspectBudget(localDb(), { p_id: id, p_owner: owner }),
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
