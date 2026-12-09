import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "#types/supabase/database";
import { budgetCall, budgetStop, positiveTokenCount, stopBudget } from "@server/services/agent/budget/budget.service";
import type { AiModel } from "./ai-model";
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
  request: typeof fetch = fetch,
): AiModel {
  return {
    async generate(input) {
      const model = config.aiModel?.trim();
      const apiKey = config.anthropicApiKey?.trim();
      const outputLimit = positiveTokenCount(config.aiMaxOutputTokens);
      const imageCount = (input.images?.length ?? 0) + Number(!!input.image);
      if (imageCount > 1500) {
        await stopBudget(client, { p_id: id, p_owner: owner, p_reason: "unsupported_provider" });
        throw budgetStop();
      }

      let text;
      if (config.aiProvider === "test") {
        const usage = testModelUsage;
        text = await budgetCall(client, id, owner, stage, { inputTokens: usage.input_tokens, maxOutput: usage.output_tokens }, async (output) => ({
          result: output === usage.output_tokens ? (await createTestModel()(input)).text : undefined,
          outputTokens: output,
        }));
      } else if (config.aiProvider === "anthropic" && model && apiKey && outputLimit >= 16) {
        const body = analysisMessage(model, input);
        const headers = anthropicHeaders(apiKey);
        const inputTokens = await countInputTokens(body, headers, request);
        text = await budgetCall(client, id, owner, stage, { inputTokens, maxOutput: outputLimit }, async (maxTokens) =>
          readAnalysisMessage(await sendClaudeMessage({ ...body, max_tokens: maxTokens }, headers, 45_000, request)),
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
