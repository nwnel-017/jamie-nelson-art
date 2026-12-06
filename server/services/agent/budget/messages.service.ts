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

interface MessagesConfig {
  model: string;
  apiKey: string;
  inputBound: string | number;
  outputCap: string | number;
}

function messagesUsage(bytes: Buffer, stream: boolean, model: string) {
  let message;
  let output;
  if (stream) {
    const events = readStreamEvents(bytes).filter((event) => event.type !== "ping");
    const starts = events.filter((event) => event.type === "message_start");
    const stops = events.filter((event) => event.type === "message_stop");
    const deltas = events.filter((event) => event.type === "message_delta");
    const final = deltas.at(-1);
    if (starts.length !== 1 || starts[0] !== events[0] ||
      stops.length !== 1 || stops[0] !== events.at(-1) ||
      final !== events.at(-2) || !final?.delta?.stop_reason ||
      events.some((event) => event.type === "error")) {
      throw new Error("Unknown Messages stream usage");
    }
    message = starts[0].message;
    let previousOutput = message?.usage?.output_tokens;
    if (!Number.isSafeInteger(previousOutput) || previousOutput < 0) {
      throw new Error("Unknown Messages output usage");
    }
    for (const delta of deltas) {
      const cumulativeOutput = delta.usage?.output_tokens;
      if (!Number.isSafeInteger(cumulativeOutput) || cumulativeOutput < previousOutput) {
        throw new Error("Inconsistent Messages output usage");
      }
      previousOutput = cumulativeOutput;
      for (const field of ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]) {
        if (delta.usage?.[field] !== undefined &&
          delta.usage[field] !== (message?.usage?.[field] ?? 0)) {
          throw new Error("Inconsistent Messages input usage");
        }
      }
    }
    output = previousOutput;
  } else {
    message = JSON.parse(bytes.toString("utf8"));
    if (!message?.stop_reason) throw new Error("Incomplete Messages response");
    output = message.usage?.output_tokens;
  }
  const usage = message?.usage;
  const input = usage?.input_tokens;
  const written = usage?.cache_creation_input_tokens === undefined ? 0 : usage.cache_creation_input_tokens;
  const cached = usage?.cache_read_input_tokens === undefined ? 0 : usage.cache_read_input_tokens;
  const totalInput = input + written + cached;
  if (message?.type !== "message" || message.model !== model ||
    typeof message.id !== "string" || !message.id ||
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
  stage: "implementation" | "verification",
  body: Record<string, unknown>,
  beta: string | undefined,
  workerScope?: string,
  request: typeof fetch = fetch,
) {
  const inputBound = positiveTokenCount(config.inputBound);
  const outputCap = positiveTokenCount(config.outputCap);
  const requestedOutput = Math.min(positiveTokenCount(body.max_tokens), outputCap);
  const supported = body.model === config.model &&
    Object.keys(body).every((key) => fields.has(key)) &&
    supportedMessages(body.messages) &&
    (body.stream === undefined || typeof body.stream === "boolean") &&
    (body.tools === undefined || (Array.isArray(body.tools) && body.tools.every(
      (tool) => tool && (tool.type === undefined || tool.type === "custom") &&
        typeof tool.name === "string" && tool.input_schema && typeof tool.input_schema === "object",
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
  const stream = body.stream === true;
  return budgetWorkerCall(
    client, id, owner, stage, workerScope, allowance(), inputBound, Math.min(requestedOutput, model.max_tokens), stream,
    (maxTokens) => request("https://api.anthropic.com/v1/messages", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(300_000),
      headers: {
        "x-api-key": config.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        ...(beta ? { "anthropic-beta": beta } : {}),
      },
      body: JSON.stringify({ ...body, max_tokens: maxTokens }),
    }),
    (bytes) => messagesUsage(bytes, stream, config.model),
  );
}
