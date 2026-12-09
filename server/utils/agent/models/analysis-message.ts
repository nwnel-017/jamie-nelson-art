import { z } from "zod";
import type { AiModelInput } from "./ai-model";

export function analysisMessage(model: string, input: AiModelInput) {
  return {
    model,
    system: input.systemPrompt,
    messages: [{
      role: "user",
      content: [
        {
          type: "text",
          text: JSON.stringify({
            instructions: input.instructions,
            changeOptions: input.changeOptions,
            ...(input.draft
              ? {
                  design_draft: input.draft,
                  user_answers: input.answers ?? [],
                }
              : {}),
          }),
        },
        ...(input.images ?? []).flatMap((image) => [
          {
            type: "text",
            text: JSON.stringify({
              image_id: image.id,
              question_id: image.question_id,
              filename: image.filename,
            }),
          },
          { type: "image", source: { type: "url", url: image.url } },
        ]),
        ...(input.image
          ? [
              {
                type: "image",
                source: {
                  type: "base64", media_type: input.image.mimeType,
                  data: Buffer.from(input.image.bytes).toString("base64"),
                },
              },
            ]
          : []),
      ],
    }],
  };
}

const message = z.object({
  stop_reason: z.string(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: z.object({
    output_tokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    cache_read_input_tokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish(),
  }),
});

export async function readAnalysisMessage(response: Response) {
  if (!response.ok) throw new Error("Claude request failed");
  const result = message.parse(await response.json());
  const text = result.content.filter((block) => block.type === "text").map((block) => block.text).join("");
  return {
    result: ["end_turn", "max_tokens"].includes(result.stop_reason) && text.length <= 64 * 1024 ? text : undefined,
    outputTokens: result.usage.output_tokens,
    cachedTokens: result.usage.cache_read_input_tokens ?? 0,
  };
}
