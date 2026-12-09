import { expect } from "vitest";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "../../types/supabase/database";
import { createAiModel } from "../../server/utils/agent/models/model-factory";

export const owner = "budget-owner";
export const analysisConfig = {
  aiProvider: "anthropic",
  aiMaxOutputTokens: 8192,
  aiModel: "claude-test",
  anthropicApiKey: "fake",
};

export const usage = { input_tokens: 1000, output_tokens: 100, cached_tokens: 500 };
export const success = async () => ({ usage, text: "{}" });
export function analysisModel(
  db: ReturnType<typeof localDb>,
  id: string,
  stage: "analysis" | "clarification",
  call: () => Promise<{ usage: Pick<typeof usage, "output_tokens" | "cached_tokens">; text?: string }>,
) {
  return createAiModel(analysisConfig, db, id, owner, stage, async (url) => {
    if (String(url).endsWith("/count_tokens")) return Response.json({ input_tokens: usage.input_tokens });
    const result = await call();
    return Response.json({
      stop_reason: result.text === undefined ? "max_tokens" : "end_turn",
      usage: { output_tokens: result.usage.output_tokens, cache_read_input_tokens: result.usage.cached_tokens },
      content: result.text === undefined ? [] : [{ type: "text", text: result.text }],
    });
  });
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
