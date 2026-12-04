import { z } from "zod";
import type { AiModelInput, ModelCall } from "./ai-model";
import { matchesResponseModel } from "./provider-endpoint";

interface ChatCompletionConfig {
  apiKey: string;
  model: string;
  endpoint: URL;
  outputLimit: number;
}

const completion = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.literal("stop"),
        message: z.object({
          content: z
            .string()
            .min(1)
            .max(64 * 1024),
          refusal: z.null().optional(),
        }),
      }),
    )
    .min(1),
});

const tokenCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const chatUsage = z.object({
  id: z.string().trim().min(1),
  model: z.string(),
  service_tier: z.literal("default"),
  usage: z.object({
    prompt_tokens: tokenCount,
    completion_tokens: tokenCount,
    total_tokens: tokenCount,
    prompt_tokens_details: z.object({ cached_tokens: tokenCount.optional() }).optional(),
  }),
});

/** OpenAI-compatible transport; the verification agent remains provider-neutral. */
export function createChatCompletionCall(
  config: ChatCompletionConfig,
  request: typeof fetch = fetch,
): ModelCall {
  return async (input: AiModelInput, requestId: string) => {
    const response = await request(config.endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        "X-Client-Request-Id": requestId,
      },
      body: JSON.stringify({
        model: config.model,
        service_tier: "default",
        response_format: { type: "json_object" },
        max_completion_tokens: config.outputLimit,
        messages: [
          { role: "system", content: input.systemPrompt },
          {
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
                { type: "image_url", image_url: { url: image.url } },
              ]),
              ...(input.image
                ? [
                    {
                      type: "image_url",
                      image_url: {
                        url: `data:${input.image.mimeType};base64,${Buffer.from(input.image.bytes).toString("base64")}`,
                      },
                    },
                  ]
                : []),
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) throw new Error("Provider request failed");
    const body: unknown = await response.json();
    const { model, usage } = chatUsage.parse(body);
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
    if (!matchesResponseModel(config.model, model) || usage.total_tokens !== usage.prompt_tokens + usage.completion_tokens || cached > usage.prompt_tokens) {
      throw new Error("Invalid completion usage");
    }
    const result = completion.safeParse(body);
    return {
      usage: { input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens, cached_tokens: cached },
      text: result.success ? result.data.choices[0]!.message.content : undefined,
    };
  };
}
