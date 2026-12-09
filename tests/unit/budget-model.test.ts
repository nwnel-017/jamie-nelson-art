import { expect, it, vi } from "vitest";
import { createAiModel } from "../../server/utils/agent/models/model-factory";

it.each(["unavailable", "invalid reservation"])("%s budget prevents contacting the provider", async (mode) => {
  vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", "2000000");
  const call = vi.fn().mockResolvedValue(Response.json({ input_tokens: 100 }));
  const model = createAiModel(
    {
      aiProvider: "anthropic", aiMaxOutputTokens: 8192,
      aiModel: "claude-test",
      anthropicApiKey: "fake",
    },
    { rpc: async () => mode === "unavailable"
      ? { error: new Error("unavailable") }
      : { data: { state: "reserved", max_output_tokens: 0 }, error: null } } as never,
    "update",
    "owner",
    "analysis",
    call,
  );
  await expect(
    model.generate({
      systemPrompt: "JSON",
      instructions: "test",
      changeOptions: [],
    }),
  ).rejects.toMatchObject({ code: "BUDGET_STOP" });
  expect(call).toHaveBeenCalledTimes(1);
  expect(call.mock.calls[0]?.[0]).toBe("https://api.anthropic.com/v1/messages/count_tokens");
  vi.unstubAllEnvs();
});
