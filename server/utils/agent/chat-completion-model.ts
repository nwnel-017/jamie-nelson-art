import { chatCompletionOutputLimit } from "./chat-completion-limit";
import { z } from "zod";
import { AiModelAdapter, type AiModel, type RecordModelUsage } from "./ai-model";
import { HandoffError } from "./errors";

interface ChatCompletionConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
  accounting: { requestId: string; recordUsage: RecordModelUsage };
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
export function createChatCompletionModel(
  config: ChatCompletionConfig,
  request: typeof fetch = fetch,
): AiModel {
  if (!config.apiKey.trim() || !config.model.trim())
    throw new HandoffError(
      503,
      "Configure the AI API key and model before verifying designs.",
    );
  let endpoint: URL;
  try {
    endpoint = new URL(`${config.baseUrl.replace(/\/$/, "")}/chat/completions`);
    if (
      endpoint.protocol !== "https:" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    )
      throw new Error();
  } catch {
    throw new HandoffError(503, "The AI API URL is not configured correctly.");
  }
  return new AiModelAdapter(async (input) => {
    const signal = AbortSignal.timeout(45_000);
    try {
      const { accounting } = config;
      const response = await request(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
          "X-Client-Request-Id": accounting.requestId,
        },
        body: JSON.stringify({
          model: config.model,
          service_tier: "default",
          response_format: { type: "json_object" },
          max_completion_tokens: chatCompletionOutputLimit,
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
        signal,
      });
      if (!response.ok) throw new Error();
      const body: unknown = await response.json();
      const { model, usage } = chatUsage.parse(body);
      const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
      if (model !== config.model || usage.total_tokens !== usage.prompt_tokens + usage.completion_tokens || cached > usage.prompt_tokens) {
        throw new Error("Invalid completion usage");
      }
      await accounting.recordUsage({
        input_tokens: usage.prompt_tokens,
        output_tokens: usage.completion_tokens,
        cached_tokens: cached,
      });
      const result = completion.parse(body);
      return result.choices[0]!.message.content;
    } catch (error) {
      if (error instanceof HandoffError) throw error;
      if (signal.aborted)
        throw new HandoffError(
          504,
          "Design verification timed out. Please try again.",
        );
      throw new HandoffError(
        502,
        "Could not verify the design. Please try again.",
      );
    }
  });
}
