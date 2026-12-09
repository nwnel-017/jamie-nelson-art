import { z } from "zod";

const modelInfo = z.object({
  type: z.literal("model"),
  id: z.string().regex(/^claude-[A-Za-z0-9._-]{1,93}$/),
  lifecycle: z.string().optional(),
  max_input_tokens: z.number().int().positive(),
  max_tokens: z.number().int().positive(),
});

export async function getClaudeModel(model: string, apiKey: string, request = fetch) {
  const response = await request(`https://api.anthropic.com/v1/models/${encodeURIComponent(model)}`, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { "x-api-key": apiKey, "anthropic-version": "2026-10-21" },
  });
  if (!response.ok) throw new Error("Claude model lookup failed");
  const info = modelInfo.parse(await response.json());
  if (info.lifecycle === "retired") throw new Error("Claude model is retired");
  return info;
}
