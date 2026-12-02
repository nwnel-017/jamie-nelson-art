import { expect, it, vi } from "vitest";
import { budgetResponse } from "../../server/services/design-budget.service";
import { createVerificationModel } from "../../server/utils/agent/model-factory";

it.each(["unavailable", "smaller reservation"])("%s budget prevents contacting the provider", async (mode) => {
  vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", "2000000");
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const model = createVerificationModel(
    {
      aiProvider: "chat-completions", aiInputTokenBound: 1047576, aiMaxOutputTokens: 8192,
      aiModel: "gpt-4.1-2025-04-14",
      aiApiKey: "fake",
      providerBaseUrl: "https://api.openai.com/v1",
    },
    { rpc: async () => mode === "unavailable"
      ? { error: new Error("unavailable") }
      : { data: { state: "reserved", max_output_tokens: 606 }, error: null } } as never,
    "update",
    "owner",
    "analysis",
  );
  await expect(
    model.generate({
      systemPrompt: "JSON",
      instructions: "test",
      changeOptions: [],
    }),
  ).rejects.toMatchObject({ code: "BUDGET_STOP" });
  expect(request).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});


it("admits local namespaced tools and rejects hosted or nested tools before sending", async () => {
  vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", "2000000");
  try {
    const leaf = { type: "function", name: "browser_navigate", parameters: {} };
    const namespace = { type: "namespace", name: "browser", tools: [leaf] };
    for (const [tool, allowed] of [
      [namespace, true],
      [{ ...namespace, tools: [{ type: "custom", name: "local" }] }, true],
      [{ ...namespace, tools: [{ type: "web_search" }] }, false],
      [{ ...namespace, tools: [{ type: "mcp", server_url: "https://example.test" }] }, false],
      [{ ...namespace, tools: [namespace] }, false],
      [null, false],
    ] as const) {
      const rpc = vi.fn(async (name) => ({ data: name === "reserve_budget" ? { state: "reserved", max_output_tokens: 8192 } : { state: "running" }, error: null }));
      const request = vi.fn(async () => { throw new Error("controlled transport failure"); });
      await expect(budgetResponse({ aiProvider: "responses", planningInputTokenBound: 1050000, aiMaxOutputTokens: 8192, aiModel: "gpt-5.4", aiApiKey: "fake", providerBaseUrl: "https://api.openai.com/v1" }, { rpc } as never, "update", "owner", "implementation", { model: "gpt-5.4", input: [], tools: [tool] }, request)).rejects.toMatchObject({ code: "BUDGET_STOP" });
      expect(request).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(rpc.mock.calls.map(([name]) => name)).toEqual(allowed ? ["reserve_budget", "mark_budget_usage_uncertain"] : ["stop_budget"]);
    }
  } finally { vi.unstubAllEnvs(); }
});

it("forwards to the configured Responses pathname when the base URL has an empty fragment", async () => {
  vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", "2000000");
  try {
    const rpc = vi.fn()
      .mockResolvedValueOnce({ data: { state: "reserved", max_output_tokens: 8192 }, error: null })
      .mockResolvedValueOnce({ data: { state: "settled" }, error: null });
    const request = vi.fn((_url: Parameters<typeof fetch>[0]) => Promise.resolve(Response.json({
      id: "response",
      model: "configured-model",
      service_tier: "default",
      status: "completed",
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } },
    })));
    await budgetResponse({
      aiProvider: "responses",
      aiModel: "configured-model",
      aiApiKey: "fake",
      providerBaseUrl: "https://provider.example/v1/# ",
      planningInputTokenBound: 1050000,
      aiMaxOutputTokens: 8192,
    }, { rpc } as never, "update", "owner", "implementation", { model: "configured-model", input: [] }, request);
    expect(String(request.mock.calls[0]?.[0])).toBe("https://provider.example/v1/responses");
    expect(rpc).toHaveBeenLastCalledWith("settle_budget", expect.objectContaining({ p_output_tokens: 5 }));
  } finally {
    vi.unstubAllEnvs();
  }
});
