import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "#types/supabase/database";
import { allowance, callBudgetRpc, budgetStop } from "@server/services/design-budget.service";
import type { AiModel, ModelUsage } from "./ai-model";
import { chatCompletionOutputLimit } from "./chat-completion-limit";
import { createChatCompletionModel } from "./chat-completion-model";
import { createTestModel } from "./test-model";

export interface VerificationModelConfig {
  aiProvider: string;
  aiApiKey: string;
  aiModel: string;
  aiBaseUrl: string;
}

const requirementsModel = "gpt-4.1-2025-04-14";
const openAiBaseUrl = "https://api.openai.com/v1";

export function createVerificationModel(
  config: VerificationModelConfig,
  client: SupabaseClient<Database>,
  id: string,
  owner: string,
  stage: "analysis" | "clarification",
  request: typeof fetch = fetch,
): AiModel {
  const isTest = config.aiProvider === "test";
  return {
    async generate(input) {
      const limit = allowance();
      const imageCount = (input.images?.length ?? 0) + Number(!!input.image);
      const supported = isTest || (
        config.aiProvider === "chat-completions" &&
        config.aiModel === requirementsModel &&
        config.aiBaseUrl.replace(/\/$/, "") === openAiBaseUrl &&
        !!config.aiApiKey.trim()
      );
      if (!limit || !supported || imageCount > 1500) {
        await callBudgetRpc(client, "stop_budget", { p_id: id, p_owner: owner, p_reason: !limit ? "invalid_configuration" : "unsupported_provider" });
        throw budgetStop();
      }

      const requestId = randomUUID();
      const admitted = await callBudgetRpc(client, "reserve_budget", {
        p_id: id,
        p_owner: owner,
        p_allowance: limit,
        p_image_count: imageCount,
        p_request_id: requestId,
        p_stage: stage,
        p_model: requirementsModel,
        p_max_output_tokens: chatCompletionOutputLimit,
        p_require_full_output: true,
      });
      if (admitted.state !== "reserved") throw budgetStop();

      async function uncertain(): Promise<never> {
        await callBudgetRpc(client, "mark_budget_usage_uncertain", { p_id: id, p_owner: owner, p_request_id: requestId });
        throw budgetStop();
      }

      if (admitted.max_output_tokens !== chatCompletionOutputLimit) return uncertain();

      let usageRecorded = false;
      async function recordUsage(usage: ModelUsage) {
        const settled = await callBudgetRpc(client, "settle_budget", {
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
        const model = isTest
          ? createTestModel(recordUsage)
          : createChatCompletionModel({
              apiKey: config.aiApiKey,
              model: config.aiModel,
              baseUrl: config.aiBaseUrl,
              accounting: { requestId, recordUsage },
            }, request);
        const result = await model.generate(input);
        if (usageRecorded) return result;
      } catch (error) {
        if (usageRecorded) throw error;
      }
      return uncertain();
    },
  };
}
