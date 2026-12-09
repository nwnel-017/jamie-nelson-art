import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "#types/supabase/database";
import { budgetCall, budgetStop, positiveTokenCount, stopBudget } from "@server/services/agent/budget/budget.service";
import type { AiModel, ModelCall } from "./ai-model";
import { HandoffError } from "../http/errors";
import { anthropicHeaders, countInputTokens, sendClaudeMessage } from "./anthropic-messages";
import { analysisMessage, readAnalysisMessage } from "./analysis-message";
import { createTestModel, testModelUsage } from "./test-model";

export interface AiModelConfig {
  aiProvider: string;
  anthropicApiKey?: string;
  aiModel?: string;
  aiMaxOutputTokens?: string | number;
}

export function createAiModel(
  config: AiModelConfig,
  client: SupabaseClient<Database>,
  id: string,
  owner: string,
  stage: "analysis" | "clarification",
  testProvider?: { call: ModelCall; inputTokens: number },
): AiModel {
  return {
    async generate(input) {
      const model = config.aiModel?.trim();
      const apiKey = config.anthropicApiKey?.trim();
      const outputLimit = positiveTokenCount(config.aiMaxOutputTokens);
      const fake = config.aiProvider === "test"
        ? { call: createTestModel(), inputTokens: testModelUsage.input_tokens }
        : testProvider;

      let text;
      if (fake) {
        const cap = config.aiProvider === "test" ? testModelUsage.output_tokens : outputLimit;
        text = await budgetCall(client, id, owner, stage, fake.inputTokens, cap, async (_output, requestId) => {
          const result = await fake.call(input, requestId);
          return {
            result: result.text,
            outputTokens: result.usage.output_tokens,
            cachedTokens: result.usage.cached_tokens,
          };
        });
      } else if (config.aiProvider === "anthropic" && model && apiKey && outputLimit >= 16) {
        const body = analysisMessage(model, input);
        const headers = anthropicHeaders(apiKey);
        let inputTokens;
        try {
          inputTokens = await countInputTokens(body, headers);
        } catch {
          throw new HandoffError(502, "Could not count Claude input tokens. Please try again.");
        }
        text = await budgetCall(client, id, owner, stage, inputTokens, outputLimit, async (maxTokens) =>
          readAnalysisMessage(await sendClaudeMessage({ ...body, max_tokens: maxTokens }, headers, 45_000)),
        );
      } else {
        await stopBudget(client, { p_id: id, p_owner: owner, p_reason: "unsupported_provider" });
        throw budgetStop();
      }

      if (!text) throw new HandoffError(502, "Could not verify the design. Please try again.");
      return { text };
    },
  };
}
