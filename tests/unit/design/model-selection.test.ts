import { createAiModel } from "../../../server/utils/agent/models/model-factory";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const input = { systemPrompt: "JSON", instructions: "test", changeOptions: [] };

beforeEach(() => vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", "10000"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test.each(["unknown", "anthropic"])(
  "invalid %s configuration stops the budget before inference",
  async (aiProvider) => {
    const rpc = vi.fn().mockResolvedValue({ data: { state: "stopped" }, error: null });
    const model = createAiModel({ aiProvider }, { rpc } as never, "update", "owner", "analysis");

    await expect(model.generate(input)).rejects.toMatchObject({ code: "BUDGET_STOP" });
    expect(rpc).toHaveBeenCalledWith("stop_budget", expect.objectContaining({
      p_reason: "unsupported_provider",
    }));
  },
);

test("the explicit test provider runs without paid provider settings", async () => {
  const rpc = vi.fn()
    .mockResolvedValueOnce({ data: { state: "reserved", max_output_tokens: 100 }, error: null })
    .mockResolvedValueOnce({ data: { state: "settled" }, error: null });
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const model = createAiModel({ aiProvider: "test" }, { rpc } as never, "update", "owner", "analysis");

  const result = await model.generate(input);
  expect(JSON.parse(result.text).clarifying_questions).toHaveLength(3);
  expect(rpc).toHaveBeenCalledWith("settle_budget", expect.objectContaining({
    p_input_tokens: 5000,
    p_output_tokens: 100,
  }));
  expect(request).not.toHaveBeenCalled();
});

test("analysis counts the Claude payload and uses the admitted output cap", async () => {
  const rpc = vi.fn()
    .mockResolvedValueOnce({ data: { state: "reserved", max_output_tokens: 64 }, error: null })
    .mockResolvedValueOnce({ data: { state: "settled" }, error: null });
  const request = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ input_tokens: 90 }))
    .mockResolvedValueOnce(Response.json({
      stop_reason: "max_tokens",
      usage: { input_tokens: 91, output_tokens: 5 },
      content: [{ type: "text", text: "{}" }],
    }));
  vi.stubGlobal("fetch", request);
  const model = createAiModel({
    aiProvider: "anthropic", anthropicApiKey: "fake", aiModel: "claude-test", aiMaxOutputTokens: 512,
  }, { rpc } as never, "update", "owner", "analysis");

  await expect(model.generate({
    ...input, image: { bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" },
  })).resolves.toEqual({ text: "{}" });
  const [countUrl, count] = request.mock.calls[0]!;
  const [url, inference] = request.mock.calls[1]!;
  expect(countUrl).toBe("https://api.anthropic.com/v1/messages/count_tokens");
  expect(url).toBe("https://api.anthropic.com/v1/messages");
  const counted = JSON.parse(String(count.body));
  expect(counted.messages[0].content[1]).toEqual({
    type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" },
  });
  expect(JSON.parse(String(inference.body))).toEqual({ ...counted, max_tokens: 64 });
  expect(rpc).toHaveBeenCalledWith("reserve_budget", expect.objectContaining({ p_input_bound: 90 }));
  expect(rpc).toHaveBeenCalledWith("settle_budget", expect.objectContaining({
    p_input_tokens: 90, p_output_tokens: 5,
  }));
});


test("a failed count does not reserve tokens or send inference", async () => {
  const rpc = vi.fn();
  const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", request);
  const model = createAiModel({
    aiProvider: "anthropic", anthropicApiKey: "fake", aiModel: "claude-test", aiMaxOutputTokens: 512,
  }, { rpc } as never, "update", "owner", "clarification");

  await expect(model.generate(input)).rejects.toMatchObject({ statusCode: 502 });
  expect(request).toHaveBeenCalledTimes(1);
  expect(rpc).not.toHaveBeenCalled();
});
