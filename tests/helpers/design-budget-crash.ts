import { createClient } from '@supabase/supabase-js';
import { createVerificationModel } from "../../server/utils/agent/model-factory";

const [url, id, mode, upstream] = process.argv.slice(2) as [string, string, string, string];
if (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error('Disposable local DB required');
const db = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? 'fake', { global: { fetch: (target, init) => {
  if (!process.env.BUDGET_POSTGREST_URL) return fetch(target, init);
  const headers = new Headers(init?.headers);
  headers.delete('authorization');
  return fetch(String(target).replace('/rest/v1/', '/'), { ...init, headers });
} } });
const transport = fetch;
globalThis.fetch = async (target, init) => {
  if (String(target) !== "https://api.openai.com/v1/chat/completions") return transport(target, init);
  process.send?.('reserved');
  if (mode === 'forwarded') await transport(upstream, { method: 'POST' });
  return new Promise<Response>(() => {});
};
await createVerificationModel({
  aiProvider: 'chat-completions',
  aiModel: 'gpt-4.1-2025-04-14',
  providerBaseUrl: 'https://api.openai.com/v1',
  aiApiKey: 'fake',
  aiInputTokenBound: 1047576,
  aiMaxOutputTokens: 8192,
}, db, id, 'budget-owner', 'analysis').generate({
  systemPrompt: 'Return JSON', instructions: 'Update gallery', changeOptions: [],
});
