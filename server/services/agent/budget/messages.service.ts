import type { SupabaseClient } from "@supabase/supabase-js";
import { getClaudeModel } from "@server/utils/agent/models/claude-model";
import type { Database } from "#types/supabase/database";
import {
  allowance, budgetStop, budgetWorkerCall, positiveTokenCount, readStreamEvents, stopBudget,
} from "./budget.service";

const fields = new Set([
  "model", "messages", "system", "tools", "tool_choice", "max_tokens",
  "stream", "metadata", "thinking", "output_config", "cache_control",
  "context_management", "temperature", "top_p", "top_k", "stop_sequences",
]);

// One long Claude turn can exceed 5 minutes; stays under the 60 minute implement job.
const UPSTREAM_TIMEOUT_MS = 15 * 60_000;

interface MessagesConfig {
  model: string;
  apiKey: string;
  inputBound: string | number;
  outputCap: string | number;
}

function messagesUsage(bytes: Buffer, model: string) {
  const events = readStreamEvents(bytes).filter((event) => event.type !== "ping");
  const start = events[0];
  const final = events.at(-2);
  if (start?.type !== "message_start" || final?.type !== "message_delta" ||
    !final.delta?.stop_reason || events.at(-1)?.type !== "message_stop" ||
    events.some((event) => event.type === "error")) {
    throw new Error("Incomplete Messages stream");
  }
  const usage = start.message?.usage;
  const finalUsage = final.usage;
  const input = finalUsage?.input_tokens ?? usage?.input_tokens;
  const written = finalUsage?.cache_creation_input_tokens ?? usage?.cache_creation_input_tokens ?? 0;
  const cached = finalUsage?.cache_read_input_tokens ?? usage?.cache_read_input_tokens ?? 0;
  const output = finalUsage?.output_tokens;
  const totalInput = input + written + cached;
  if (start.message?.model !== model ||
    ![input, written, cached, output, totalInput].every((tokens) => Number.isSafeInteger(tokens) && tokens >= 0)) {
    throw new Error("Unknown Messages usage");
  }
  return { input: totalInput, cached, output };
}

function supportedMessages(messages: unknown) {
  if (!Array.isArray(messages)) return false;
  let supported = true;
  JSON.stringify(messages, (_key, value) => {
    if (value?.type === "image") supported &&= value.source?.type === "base64";
    if (value?.type === "document" || value?.type === "container_upload") supported = false;
    return value;
  });
  return supported;
}

export async function budgetMessages(
  config: MessagesConfig,
  client: SupabaseClient<Database>,
  id: string,
  owner: string,
  body: Record<string, unknown>,
  beta: string | undefined,
  request: typeof fetch = fetch,
) {
  const inputBound = positiveTokenCount(config.inputBound);
  const outputCap = positiveTokenCount(config.outputCap);
  const requestedOutput = Math.min(positiveTokenCount(body.max_tokens), outputCap);
  const supported = body.model === config.model && body.stream === true &&
    Object.keys(body).every((key) => fields.has(key)) &&
    supportedMessages(body.messages) &&
    (body.tools === undefined || (Array.isArray(body.tools) && body.tools.every(
      (tool) => tool && (tool.type === undefined || tool.type === "custom"),
    ))) &&
    (!beta || (
      /^[a-z0-9, -]{1,512}$/.test(beta) &&
      !beta.split(",").some((feature) => feature.trim().startsWith("context-1m-"))
    ));
  if (!supported || !config.apiKey.trim() || !inputBound || requestedOutput < 16) {
    await stopBudget(client, { p_id: id, p_owner: owner, p_reason: "unsupported_provider" });
    throw budgetStop();
  }
  let model;
  try {
    model = await getClaudeModel(config.model, config.apiKey, request);
    if (model.id !== config.model || model.max_input_tokens > inputBound || model.max_tokens < 16) {
      throw new Error("Claude model exceeds worker bounds");
    }
  } catch {
    await stopBudget(client, { p_id: id, p_owner: owner, p_reason: "invalid_configuration" });
    throw budgetStop();
  }
  return budgetWorkerCall(
    client, id, owner, "implementation", undefined, allowance(), inputBound, Math.min(requestedOutput, model.max_tokens), true,
    (maxTokens) => request("https://api.anthropic.com/v1/messages", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers: {
        "x-api-key": config.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        ...(beta ? { "anthropic-beta": beta } : {}),
      },
      body: JSON.stringify({ ...body, max_tokens: maxTokens }),
    }),
    (bytes) => messagesUsage(bytes, config.model),
  );
}
