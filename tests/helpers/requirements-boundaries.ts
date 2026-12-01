import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import type { Database } from "../../types/supabase/database";
import type { DraftAnalysis } from "../../server/utils/agent/design-request";
export { validatePng } from "../../server/utils/agent/handoff/image";

const url = process.env.SUPABASE_URL;
if (
  !url ||
  !process.env.SUPABASE_SERVICE_ROLE_KEY ||
  !["localhost", "127.0.0.1"].includes(new URL(url).hostname)
)
  throw new Error(
    "Requirements browser tests require local SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.",
  );

export const owner = `requirements-e2e-${randomUUID()}`;
export const client = createClient<Database>(
  url,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: { persistSession: false, autoRefreshToken: false },
  },
);
let responses: Array<DraftAnalysis | Error> = [];
export function setResponses(values: Array<DraftAnalysis | Error>) {
  responses = [...values];
}
export const serverSupabaseServiceRole = () => client;
export async function fakeCompletion() {
  const response = responses.shift();
  if (!response) throw new Error("Unexpected model call");
  return Response.json({
    id: `chatcmpl-${randomUUID()}`,
    model: "gpt-4.1-2025-04-14",
    service_tier: "default",
    usage: {
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      prompt_tokens_details: { cached_tokens: 0 },
    },
    choices: [{
      finish_reason: response instanceof Error ? "length" : "stop",
      message: { content: response instanceof Error ? "" : JSON.stringify(response) },
    }],
  });
}
export const downloadImage = async () =>
  sharp({
    create: { width: 2, height: 3, channels: 4, background: "blue" },
  })
    .png()
    .toBuffer();
