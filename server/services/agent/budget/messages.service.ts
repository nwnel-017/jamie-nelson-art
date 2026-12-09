import type { SupabaseClient } from "@supabase/supabase-js";
import { anthropicHeaders, countInputTokens, sendClaudeMessage } from "@server/utils/agent/models/anthropic-messages";
import { getClaudeModel } from "@server/utils/agent/models/claude-model";
import type { Database } from "#types/supabase/database";
import {
  budgetStop, budgetCall, positiveTokenCount, stopBudget,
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
  outputCap: string | number;
}

function readStreamEvents(bytes: Buffer) {
  return bytes.toString("utf8").split(/\r?\n\r?\n/).flatMap((block) => {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
    if (!data || data === "[DONE]") return [];
    const event = JSON.parse(data);
    const name = block.split(/\r?\n/).find((line) => line.startsWith("event:"))?.slice(6).trim();
    if (name && name !== event.type) throw new Error("Inconsistent stream event");
    return [event];
  });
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
  const cached = finalUsage?.cache_read_input_tokens ?? usage?.cache_read_input_tokens ?? 0;
  const output = finalUsage?.output_tokens;
  if (start.message?.model !== model ||
    ![cached, output].every((tokens) => Number.isSafeInteger(tokens) && tokens >= 0)) {
    throw new Error("Unknown Messages usage");
  }
  return { cached, output };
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
  if (!supported || !config.apiKey.trim() || requestedOutput < 16) {
    await stopBudget(client, { p_id: id, p_owner: owner, p_reason: "unsupported_provider" });
    throw budgetStop();
  }
  let model;
  try {
    model = await getClaudeModel(config.model, config.apiKey, request);
    if (model.id !== config.model || model.max_tokens < 16) {
      throw new Error("Invalid Claude model or output limit");
    }
  } catch {
    await stopBudget(client, { p_id: id, p_owner: owner, p_reason: "invalid_configuration" });
    throw budgetStop();
  }
  const headers = anthropicHeaders(config.apiKey, beta);
  const inputTokens = await countInputTokens(body, headers, request);
  const thinking = body.thinking as { type?: string; budget_tokens?: unknown } | undefined;
  const thinkingTokens = thinking?.type === "enabled" ? positiveTokenCount(thinking.budget_tokens) : 0;
  const minOutput = Math.max(16, thinkingTokens + 1);
  return budgetCall(
    client, id, owner, "implementation", { inputTokens, maxOutput: Math.min(requestedOutput, model.max_tokens), minOutput },
    async (maxTokens) => {
      const upstream = await sendClaudeMessage({ ...body, max_tokens: maxTokens }, headers, UPSTREAM_TIMEOUT_MS, request);
      if (!upstream.ok || !upstream.body) throw new Error("Unknown upstream usage");

      // Buffer until EOF so terminal success cannot outrun durable settlement.
      const reader = upstream.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 32 * 1024 * 1024) {
          await reader.cancel();
          throw new Error("Response too large");
        }
        chunks.push(value);
      }
      const bytes = Buffer.concat(chunks);
      const usage = messagesUsage(bytes, config.model);
      return {
        result: new Response(bytes, { headers: { "content-type": "text/event-stream" } }),
        outputTokens: usage.output,
        cachedTokens: usage.cached,
      };
    },
  );
}
