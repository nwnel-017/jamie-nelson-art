import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "#types/supabase/database";
import {
  allowance,
  budgetStop,
  markBudgetUsageUncertain,
  positiveTokenCount,
  reserveBudget,
  settleBudget,
  stopBudget,
} from "@server/services/design-budget.service";
import type { AiModel, ModelUsage } from "./ai-model";
import { createChatCompletionModel } from "./chat-completion-model";
import { providerEndpoint } from "./provider-endpoint";
import { createTestModel, testModelUsage } from "./test-model";

export interface VerificationModelConfig {
  aiProvider: string;
  aiApiKey?: string;
  aiModel?: string;
  providerBaseUrl?: string;
  aiInputTokenBound?: string | number;
  aiMaxOutputTokens?: string | number;
}

function chatConfig(config: VerificationModelConfig) {
  const apiKey = config.aiApiKey?.trim();
  const model = config.aiModel?.trim();
  const endpoint = providerEndpoint(config.providerBaseUrl, "chat/completions");
  const inputBound = positiveTokenCount(config.aiInputTokenBound);
  const outputLimit = positiveTokenCount(config.aiMaxOutputTokens);
  if (!apiKey || !model || !endpoint || !inputBound || !outputLimit) return;
  return { apiKey, model, endpoint, inputBound, outputLimit };
}

export function createVerificationModel(
  config: VerificationModelConfig,
  client: SupabaseClient<Database>,
  id: string,
  owner: string,
  stage: "analysis" | "clarification",
): AiModel {
  return {
    async generate(input) {
      const isTest = config.aiProvider === "test";
      const paid = config.aiProvider === "chat-completions" ? chatConfig(config) : undefined;
      const imageCount = (input.images?.length ?? 0) + Number(!!input.image);
      if ((!isTest && !paid) || imageCount > 1500) {
        await stopBudget(client, {
          p_id: id,
          p_owner: owner,
          p_reason: "unsupported_provider",
        });
        throw budgetStop();
      }

      const requestId = randomUUID();
      const inputBound = paid?.inputBound ?? testModelUsage.input_tokens;
      const outputLimit = paid?.outputLimit ?? testModelUsage.output_tokens;
      const admitted = await reserveBudget(client, {
        p_id: id,
        p_owner: owner,
        p_allowance: allowance(),
        p_input_bound: inputBound,
        p_request_id: requestId,
        p_stage: stage,
        p_max_output_tokens: outputLimit,
        p_require_full_output: true,
      });
      if (admitted.state !== "reserved") throw budgetStop();

      async function uncertain(): Promise<never> {
        await markBudgetUsageUncertain(client, { p_id: id, p_owner: owner, p_request_id: requestId });
        throw budgetStop();
      }

      if (admitted.max_output_tokens !== outputLimit) return uncertain();

      let usageRecorded = false;
      async function recordUsage(usage: ModelUsage) {
        const settled = await settleBudget(client, {
          p_id: id,
          p_owner: owner,
          p_request_id: requestId,
          p_input_tokens: usage.input_tokens,
          p_cached_tokens: usage.cached_tokens,
          p_output_tokens: usage.output_tokens,
        });
        usageRecorded = true;
        if (settled.state !== "settled") throw budgetStop();
      }

      try {
        const model = paid
          ? createChatCompletionModel({
              apiKey: paid.apiKey,
              model: paid.model,
              endpoint: paid.endpoint,
              outputLimit,
              accounting: { requestId, recordUsage },
            })
          : createTestModel(recordUsage);
        const result = await model.generate(input);
        if (usageRecorded) return result;
      } catch (error) {
        if (usageRecorded) throw error;
      }
      return uncertain();
    },
  };
}
