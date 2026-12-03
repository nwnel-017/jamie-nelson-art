import { createVerificationModel } from "../../../server/utils/agent/model-factory";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const input = { systemPrompt: "JSON", instructions: "test", changeOptions: [] };

beforeEach(() => vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", "10000"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test.each(["unknown", "chat-completions"])(
  "invalid %s configuration stops the budget before inference",
  async (aiProvider) => {
    const rpc = vi.fn().mockResolvedValue({ data: { state: "stopped" }, error: null });
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const model = createVerificationModel({ aiProvider }, { rpc } as never, "update", "owner", "analysis");

    await expect(model.generate(input)).rejects.toMatchObject({ code: "BUDGET_STOP" });
    expect(rpc).toHaveBeenCalledWith("stop_budget", expect.objectContaining({
      p_reason: "unsupported_provider",
    }));
    expect(request).not.toHaveBeenCalled();
  },
);

test("the explicit test provider runs without paid provider settings", async () => {
  const rpc = vi.fn()
    .mockResolvedValueOnce({ data: { state: "reserved", max_output_tokens: 100 }, error: null })
    .mockResolvedValueOnce({ data: { state: "settled" }, error: null });
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const model = createVerificationModel({ aiProvider: "test" }, { rpc } as never, "update", "owner", "analysis");

  const result = await model.generate(input);
  expect(JSON.parse(result.text).clarifying_questions).toHaveLength(3);
  expect(rpc).toHaveBeenCalledWith("settle_budget", expect.objectContaining({
    p_input_tokens: 5000,
    p_output_tokens: 100,
  }));
  expect(request).not.toHaveBeenCalled();
});

test("the chat provider uses the configured model, URL, and output limit", async () => {
  const rpc = vi.fn()
    .mockResolvedValueOnce({ data: { state: "reserved", max_output_tokens: 512 }, error: null })
    .mockResolvedValueOnce({ data: { state: "settled" }, error: null });
  const request = vi.fn((_url: URL, _init: RequestInit) => Promise.resolve(Response.json({
    id: "completion",
    model: "configured-model-2026-03-05",
    service_tier: "default",
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    choices: [{ finish_reason: "stop", message: { content: "{}" } }],
  })));
  vi.stubGlobal("fetch", request);
  const model = createVerificationModel({
    aiProvider: "chat-completions",
    aiApiKey: "fake-key",
    aiModel: "configured-model",
    providerBaseUrl: "https://provider.example/v1/",
    aiInputTokenBound: "6000",
    aiMaxOutputTokens: "512",
  }, { rpc } as never, "update", "owner", "analysis");

  await expect(model.generate(input)).resolves.toEqual({ text: "{}" });
  expect(rpc).toHaveBeenCalledWith("reserve_budget", expect.objectContaining({
    p_input_bound: 6000,
    p_max_output_tokens: 512,
  }));
  const [url, init] = request.mock.calls[0]!;
  expect(url.href).toBe("https://provider.example/v1/chat/completions");
  expect(JSON.parse(String(init.body))).toMatchObject({
    model: "configured-model",
    max_completion_tokens: 512,
  });
});
