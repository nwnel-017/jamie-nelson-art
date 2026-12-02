import { expect, it, vi } from "vitest";
import { budgetResponse } from "../../server/services/design-budget.service";
import { createVerificationModel } from "../../server/utils/agent/model-factory";

it.each(["unavailable", "smaller reservation"])("%s budget prevents contacting the provider", async (mode) => {
  vi.stubEnv("AI_DESIGN_BUDGET_USD", "5");
  const request = vi.fn();
  const model = createVerificationModel(
    {
      aiProvider: "chat-completions",
      aiModel: "gpt-4.1-2025-04-14",
      aiApiKey: "fake",
      aiBaseUrl: "https://api.openai.com/v1",
    },
    { rpc: async () => mode === "unavailable"
      ? { error: new Error("unavailable") }
      : { data: { state: "reserved", max_output_tokens: 606 }, error: null } } as never,
    "update",
    "owner",
    "analysis",
    request,
  );
  await expect(
    model.generate({
      systemPrompt: "JSON",
      instructions: "test",
      changeOptions: [],
    }),
  ).rejects.toMatchObject({ code: "BUDGET_STOP" });
  expect(request).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});


it("admits local namespaced tools and rejects hosted or nested tools before sending", async () => {
  vi.stubEnv("AI_DESIGN_BUDGET_USD", "8");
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
      await expect(budgetResponse({ aiProvider: "responses", aiModel: "gpt-5.4", aiApiKey: "fake", aiBaseUrl: "https://api.openai.com/v1" }, { rpc } as never, "update", "owner", "implementation", { model: "gpt-5.4", input: [], tools: [tool] }, request)).rejects.toMatchObject({ code: "BUDGET_STOP" });
      expect(request).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(rpc.mock.calls.map(([name]) => name)).toEqual(allowed ? ["reserve_budget", "mark_budget_usage_uncertain"] : ["stop_budget"]);
    }
  } finally { vi.unstubAllEnvs(); }
});
