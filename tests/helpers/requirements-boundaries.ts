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
export async function fakeResponses() {
  const response = responses.shift();
  if (!response) throw new Error("Unexpected model call");
  return Response.json({
    id: `resp_${randomUUID()}`, model: "gpt-4.1-2025-04-14", service_tier: "default",
    status: response instanceof Error ? "failed" : "completed",
    usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150, input_tokens_details: { cached_tokens: 0 } },
    output: response instanceof Error ? [] : [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(response) }] }],
  });
}
export const downloadImage = async () =>
  sharp({
    create: { width: 2, height: 3, channels: 4, background: "blue" },
  })
    .png()
    .toBuffer();
