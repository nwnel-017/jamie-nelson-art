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
} from "@server/services/agent/budget/budget.service";
import type { AiModel, ModelCall } from "./ai-model";
import { createChatCompletionCall } from "./chat-completion-model";
import { HandoffError } from "../http/errors";
import { providerEndpoint } from "./provider-endpoint";
import { createTestModel, testModelUsage } from "./test-model";

export interface AiModelConfig {
  aiProvider: string;
  aiApiKey?: string;
  aiModel?: string;
  providerBaseUrl?: string;
  aiInputTokenBound?: string | number;
  aiMaxOutputTokens?: string | number;
}

function chatConfig(config: AiModelConfig) {
  const apiKey = config.aiApiKey?.trim();
  const model = config.aiModel?.trim();
  const endpoint = providerEndpoint(config.providerBaseUrl, "chat/completions");
  const inputBound = positiveTokenCount(config.aiInputTokenBound);
  const outputLimit = positiveTokenCount(config.aiMaxOutputTokens);
  if (!apiKey || !model || !endpoint || !inputBound || !outputLimit) return;
  return { apiKey, model, endpoint, inputBound, outputLimit };
}

function pickProvider(config: AiModelConfig) {
  if (config.aiProvider === "test") {
    return { call: createTestModel(), inputBound: testModelUsage.input_tokens, outputLimit: testModelUsage.output_tokens };
  }
  const chat = config.aiProvider === "chat-completions" ? chatConfig(config) : undefined;
  if (!chat) return;
  return { call: createChatCompletionCall(chat), inputBound: chat.inputBound, outputLimit: chat.outputLimit };
}

/** Wraps each model call in budget accounting. Tests can pass `call` to fake the provider. */
export function createAiModel(
  config: AiModelConfig,
  client: SupabaseClient<Database>,
  id: string,
  owner: string,
  stage: "analysis" | "clarification",
  call?: ModelCall,
): AiModel {
  return {
    async generate(input) {
      const provider = pickProvider(config);
      const imageCount = (input.images?.length ?? 0) + Number(!!input.image);
      if (!provider || imageCount > 1500) {
        await stopBudget(client, {
          p_id: id,
          p_owner: owner,
          p_reason: "unsupported_provider",
        });
        throw budgetStop();
      }

      const requestId = randomUUID();
      const { inputBound, outputLimit } = provider;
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

      let result;
      let settled;
      try {
        result = await (call ?? provider.call)(input, requestId);
        settled = await settleBudget(client, {
          p_id: id,
          p_owner: owner,
          p_request_id: requestId,
          p_input_tokens: result.usage.input_tokens,
          p_cached_tokens: result.usage.cached_tokens,
          p_output_tokens: result.usage.output_tokens,
        });
      } catch {
        // Usage was not recorded, so keep the full reservation.
        return uncertain();
      }
      if (settled.state !== "settled") throw budgetStop();
      if (result.text === undefined) {
        throw new HandoffError(502, "Could not verify the design. Please try again.");
      }
      return { text: result.text };
    },
  };
}
