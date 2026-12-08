import { expect, it, vi } from "vitest";
import { createAiModel } from "../../server/utils/agent/models/model-factory";

it.each(["unavailable", "smaller reservation"])("%s budget prevents contacting the provider", async (mode) => {
  vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", "2000000");
  const call = vi.fn();
  const model = createAiModel(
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
    call,
  );
  await expect(
    model.generate({
      systemPrompt: "JSON",
      instructions: "test",
      changeOptions: [],
    }),
  ).rejects.toMatchObject({ code: "BUDGET_STOP" });
  expect(call).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});
