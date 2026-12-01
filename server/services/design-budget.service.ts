import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "#types/supabase/database";
import type { AiModel } from "@server/utils/agent/ai-model";
import { createVerificationModel, type VerificationModelConfig } from "@server/utils/agent/model-factory";
import { chatCompletionOutputLimit } from "@server/utils/agent/chat-completion-model";
import { HandoffError } from "@server/utils/agent/errors";

export const budgetStopMessage =
  "Design update stopped because its spending allowance is exhausted or uncertain. Your progress has been kept. Contact the developer.";
export function budgetStop() {
  return new HandoffError(422, budgetStopMessage, "BUDGET_STOP");
}

export async function budgetAction(
  client: SupabaseClient<Database>,
  id: string,
  owner: string,
  action: string,
  payload: Json = {},
) {
  let result;
  try {
    result = await client.rpc("design_budget_action", {
      p_id: id,
      p_owner: owner,
      p_action: action,
      p_payload: payload,
    });
  } catch {
    throw budgetStop();
  }
  const { data, error } = result;
  if (error || !data || typeof data !== "object" || Array.isArray(data))
    throw budgetStop();
  if (data.state === "not_found")
    throw new HandoffError(404, "Design request not found.");
  if (data.state === "busy")
    throw new HandoffError(
      409,
      "A budgeted call is unresolved. Contact the developer if it does not finish.",
      "BUDGET_IN_PROGRESS",
    );
  return data;
}

export function allowance() {
  const value = process.env.AI_DESIGN_BUDGET_USD ?? "";
  if (!/^\d+(\.\d{1,9})?$/.test(value)) return 0;
  const [whole, fraction = ""] = value.split(".");
  const units = Number(whole) * 1e9 + Number(fraction.padEnd(9, "0"));
  return Number.isSafeInteger(units) && units > 0 ? units : 0;
}

const requirementsModel = "gpt-4.1-2025-04-14";
const openAiBaseUrl = "https://api.openai.com/v1";

const tokenCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const chatUsage = z.object({
  id: z.string().trim().min(1),
  model: z.literal(requirementsModel),
  service_tier: z.literal("default"),
  usage: z.object({
    prompt_tokens: tokenCount,
    completion_tokens: tokenCount,
    total_tokens: tokenCount,
    prompt_tokens_details: z.object({ cached_tokens: tokenCount.optional() }).optional(),
  }),
});

type ModelUsage = { input_tokens: number; output_tokens: number; cached_tokens: number };

export function createBudgetModel(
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
        await budgetAction(client, id, owner, "stop", {
          reason: !limit ? "invalid_configuration" : "unsupported_provider",
        });
        throw budgetStop();
      }

      const requestId = randomUUID();
      const admitted = await budgetAction(client, id, owner, "reserve", {
        allowance: limit,
        image_count: imageCount,
        request_id: requestId,
        stage,
        model: requirementsModel,
        max_output_tokens: chatCompletionOutputLimit,
        require_full_output: true,
      });
      if (admitted.state !== "reserved") throw budgetStop();

      async function settle(usage: ModelUsage) {
        let settled;
        try {
          settled = await budgetAction(client, id, owner, "settle", { request_id: requestId, ...usage });
        } catch {
          return uncertain();
        }
        if (settled.state !== "settled") throw budgetStop();
      }

      async function uncertain(): Promise<never> {
        await budgetAction(client, id, owner, "uncertain", { request_id: requestId });
        throw budgetStop();
      }

      if (admitted.max_output_tokens !== chatCompletionOutputLimit) return uncertain();

      if (isTest) {
        const result = await createVerificationModel(config).generate(input).catch(uncertain);
        await settle({ input_tokens: 5000, output_tokens: 100, cached_tokens: 0 });
        return result;
      }

      const model = createVerificationModel(config, async (url, init) => {
        let body: unknown;
        let usage: ModelUsage;
        try {
          const headers = new Headers(init?.headers);
          headers.set("X-Client-Request-Id", requestId);
          const response = await request(url, {
            ...init,
            headers,
            body: JSON.stringify({ ...JSON.parse(String(init?.body)), service_tier: "default" }),
          });
          if (!response.ok) return uncertain();
          body = await response.json();
          const parsed = chatUsage.parse(body).usage;
          const cached = parsed.prompt_tokens_details?.cached_tokens ?? 0;
          if (parsed.total_tokens !== parsed.prompt_tokens + parsed.completion_tokens || cached > parsed.prompt_tokens) {
            return uncertain();
          }
          usage = {
            input_tokens: parsed.prompt_tokens,
            output_tokens: parsed.completion_tokens,
            cached_tokens: cached,
          };
        } catch {
          return uncertain();
        }
        await settle(usage);
        return Response.json(body);
      });
      return model.generate(input);
    },
  };
}

function localTool(tool: unknown): boolean {
  if (!tool || typeof tool !== "object") return false;
  const value = tool as Record<string, unknown>;
  return ["function", "custom"].includes(String(value.type)) && typeof value.name === "string" && !!value.name.trim();
}

function supportedTool(tool: unknown): boolean {
  if (localTool(tool)) return true;
  if (!tool || typeof tool !== "object") return false;
  const value = tool as Record<string, unknown>;
  return value.type === "namespace" && typeof value.name === "string" && !!value.name.trim() &&
    Object.keys(value).every(key => ["type", "name", "description", "tools"].includes(key)) &&
    Array.isArray(value.tools) && value.tools.every(localTool);
}

// External workers forward their inference through this Responses transport.
export async function budgetResponse(
  config: VerificationModelConfig,
  client: SupabaseClient<Database>,
  id: string,
  owner: string,
  stage: "analysis" | "clarification" | "implementation" | "verification" | "repair",
  body: Record<string, unknown>,
  request: typeof fetch = fetch,
  workerScope?: string,
): Promise<Response> {
  const keys = new Set(["model", "instructions", "input", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "text", "stream", "store", "include", "prompt_cache_key", "service_tier", "max_output_tokens", "truncation", "metadata", "client_metadata"]);
  const tools = body.tools as Array<Record<string, unknown>> | undefined;
  const boundedInput = Array.isArray(body.input) && body.input.every((item) => {
    if (!item || typeof item !== "object") return false;
    if (item.type === "message" || (!item.type && item.role)) {
      return typeof item.content === "string" || (Array.isArray(item.content) && item.content.every((part: Record<string, unknown>) =>
        part && ["input_text", "output_text", "input_image"].includes(String(part.type)) && !part.file_id));
    }
    return ["reasoning", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output", "compaction"].includes(item.type);
  });
  let imageCount = 0;
  let validImages = true;
  JSON.stringify(body.input, (_key, value) => {
    if (value?.type === "input_image") {
      imageCount++;
      validImages &&= typeof value.image_url === "string" &&
        [undefined, "auto", "low", "high", ...(config.aiModel.startsWith("gpt-5.4") ? ["original"] : [])].includes(value.detail);
    }
    return value;
  });
  const supported = validImages && imageCount <= 1500 && boundedInput && config.aiProvider === "responses" &&
    ["gpt-4.1-2025-04-14", "gpt-5.4", "gpt-5.4-2026-03-05"].includes(config.aiModel) &&
    body.model === config.aiModel &&
    config.aiBaseUrl.replace(/\/$/, "") === "https://api.openai.com/v1" && !!config.aiApiKey.trim() &&
    Object.keys(body).every((key) => keys.has(key)) &&
    (!body.service_tier || body.service_tier === "default") &&
    (!body.store || body.store === false) &&
    (!tools || (Array.isArray(tools) && tools.every(supportedTool))) &&
    (body.stream === undefined || typeof body.stream === "boolean") &&
    (body.max_output_tokens === undefined || (Number.isSafeInteger(body.max_output_tokens) && Number(body.max_output_tokens) >= 16));
  const limit = allowance();
  if (!supported || !limit) {
    await budgetAction(client, id, owner, "stop", { reason: !limit ? "invalid_configuration" : "unsupported_provider" });
    throw budgetStop();
  }
  const requestId = randomUUID();
  const admitted = await budgetAction(client, id, owner, "reserve", {
    allowance: limit, image_count: imageCount, request_id: requestId, stage, model: config.aiModel,
    ...(workerScope ? { worker_scope: workerScope } : {}),
    max_output_tokens: Number(body.max_output_tokens ?? 8192),
  });
  if (admitted.state !== "reserved") throw budgetStop();
  try {
    const upstream = await request("https://api.openai.com/v1/responses", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(300_000),
      headers: { Authorization: `Bearer ${config.aiApiKey}`, "Content-Type": "application/json", "X-Client-Request-Id": requestId },
      body: JSON.stringify({ ...body, service_tier: "default", max_output_tokens: Number(admitted.max_output_tokens), store: false, truncation: "disabled" }),
    });
    if (!upstream.ok || !upstream.body) throw new Error("Unknown upstream usage");
    // Buffer until EOF so terminal success cannot outrun durable settlement.
    const reader = upstream.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 32 * 1024 * 1024) { await reader.cancel(); throw new Error("Response too large"); }
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks);
    let result;
    if (body.stream) {
      const events = bytes.toString("utf8").split(/\r?\n\r?\n/).flatMap((block) => {
        const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
        if (!data || data === "[DONE]") return [];
        const event = JSON.parse(data);
        const name = block.split(/\r?\n/).find((line) => line.startsWith("event:"))?.slice(6).trim();
        if (name && name !== event.type) throw new Error("Inconsistent stream event");
        return [event];
      });
      const terminals = events.filter((item) => ["response.completed", "response.incomplete", "response.failed"].includes(item.type));
      if (terminals.length !== 1 || events.at(-1) !== terminals[0] || events.some((item) => item.type === "error")) throw new Error("Unknown stream usage");
      const terminal = terminals[0].response;
      if (terminals[0].type !== `response.${terminal?.status}` ||
        events.some((item) => (item.response && item.response.id !== terminal?.id) || (item.response_id !== undefined && item.response_id !== terminal?.id)))
        throw new Error("Inconsistent stream usage");
      result = terminal;
    } else result = JSON.parse(bytes.toString("utf8"));
    const usage = result?.usage;
    if (!result || ![config.aiModel, ...(config.aiModel === "gpt-5.4" ? ["gpt-5.4-2026-03-05"] : [])].includes(result.model) ||
      result.service_tier !== "default" || typeof result.id !== "string" || !result.id.trim() ||
      !["completed", "incomplete", "failed"].includes(result.status) || !usage ||
      ![usage.input_tokens, usage.output_tokens, usage.total_tokens, usage.input_tokens_details?.cached_tokens].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      usage.total_tokens !== usage.input_tokens + usage.output_tokens ||
      usage.input_tokens_details.cached_tokens > usage.input_tokens ||
      (usage.output_tokens_details?.reasoning_tokens !== undefined &&
        (!Number.isSafeInteger(usage.output_tokens_details.reasoning_tokens) || usage.output_tokens_details.reasoning_tokens < 0 || usage.output_tokens_details.reasoning_tokens > usage.output_tokens))) throw new Error("Unknown usage");
    const settled = await budgetAction(client, id, owner, "settle", {
      request_id: requestId, input_tokens: usage.input_tokens,
      cached_tokens: usage.input_tokens_details.cached_tokens, output_tokens: usage.output_tokens,
    });
    if (settled.state !== "settled") throw new Error("Unsettled usage");
    return new Response(bytes, { headers: { "content-type": body.stream ? "text/event-stream" : "application/json" } });
  } catch {
    await budgetAction(client, id, owner, "uncertain", { request_id: requestId });
    throw budgetStop();
  }
}
