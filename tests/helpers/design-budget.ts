import { expect } from "vitest";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "../../types/supabase/database";
import { createAiModel } from "../../server/utils/agent/models/model-factory";
import type { ModelCall } from "../../server/utils/agent/models/ai-model";

export const owner = "budget-owner";
export const responsesConfig = {
  aiProvider: "responses",
  planningInputTokenBound: 1050000,
  aiMaxOutputTokens: 8192,
  aiModel: "gpt-4.1-2025-04-14",
  aiApiKey: "fake",
  providerBaseUrl: "https://api.openai.com/v1",
};
export const chatConfig = { ...responsesConfig, aiProvider: "chat-completions", aiInputTokenBound: 1047576 };

export const usage = { input_tokens: 1000, output_tokens: 100, cached_tokens: 500 };
export const success: ModelCall = async () => ({ usage, text: "{}" });
export function chatModel(
  db: ReturnType<typeof localDb>,
  id: string,
  stage: "analysis" | "clarification",
  call: ModelCall,
) {
  return createAiModel(chatConfig, db, id, owner, stage, call);
}
export const modelInput = {
  systemPrompt: "Return JSON",
  instructions: "Update gallery",
  changeOptions: [],
};
export function localDb() {
  const url = process.env.BUDGET_POSTGREST_URL ?? process.env.SUPABASE_URL!;
  expect(["127.0.0.1", "localhost"]).toContain(new URL(url).hostname);
  const transport = fetch;
  return createClient<Database>(
    url,
    process.env.SUPABASE_SERVICE_ROLE_KEY ?? "fake",
    {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: (url, init) => {
          if (!process.env.BUDGET_POSTGREST_URL) return transport(url, init);
          // Standalone PostgREST uses root routes without Supabase gateway auth.
          const headers = new Headers(init?.headers);
          headers.delete("authorization");
          return transport(String(url).replace("/rest/v1/", "/"), {
            ...init,
            headers,
          });
        },
      },
    },
  );
}
export async function createDesignRequest(db: ReturnType<typeof localDb>) {
  const id = randomUUID();
  const { error } = await db
    .from("design_requests")
    .insert({
      id,
      canva_user_id: owner,
      instructions: "Update gallery",
      design_image: "https://example.com/image.png",
      requirements: [],
      ambiguities: [],
      clarifying_questions: [],
    });
  expect(error).toBeNull();
  return id;
}
