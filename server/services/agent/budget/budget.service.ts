import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "#types/supabase/database";
import { providerEndpoint, matchesResponseModel } from "@server/utils/agent/models/provider-endpoint";
import { HandoffError } from "@server/utils/agent/http/errors";

export const budgetStopMessage =
  "Design update stopped because its spending allowance is exhausted or uncertain. Your progress has been kept. Contact the developer.";
export function budgetStop() {
  return new HandoffError(422, budgetStopMessage, "BUDGET_STOP");
}

type BudgetRpcs = Pick<Database["public"]["Functions"],
  | "reserve_budget" | "settle_budget" | "stop_budget" | "inspect_budget"
  | "mark_budget_usage_uncertain" | "check_budget_for_dispatch"
  | "authorize_budget_worker" | "complete_budget_worker" | "inspect_budget_worker"
>;

async function callBudgetRpc<Name extends keyof BudgetRpcs>(
  client: SupabaseClient<Database>,
  name: Name,
  args: BudgetRpcs[Name]["Args"],
) {
  let result: { data: Json; error: unknown };
  try {
    result = await client.rpc(name, args);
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
      "An inference call is already active. Contact the developer if it does not finish.",
      "BUDGET_IN_PROGRESS",
    );
  return data;
}

export function reserveBudget(client: SupabaseClient<Database>, args: BudgetRpcs["reserve_budget"]["Args"]) {
  return callBudgetRpc(client, "reserve_budget", args);
}

export function settleBudget(client: SupabaseClient<Database>, args: BudgetRpcs["settle_budget"]["Args"]) {
  return callBudgetRpc(client, "settle_budget", args);
}

export function stopBudget(client: SupabaseClient<Database>, args: BudgetRpcs["stop_budget"]["Args"]) {
  return callBudgetRpc(client, "stop_budget", args);
}

export function inspectBudget(client: SupabaseClient<Database>, args: BudgetRpcs["inspect_budget"]["Args"]) {
  return callBudgetRpc(client, "inspect_budget", args);
}

export function markBudgetUsageUncertain(client: SupabaseClient<Database>, args: BudgetRpcs["mark_budget_usage_uncertain"]["Args"]) {
  return callBudgetRpc(client, "mark_budget_usage_uncertain", args);
}

export function checkBudgetForDispatch(client: SupabaseClient<Database>, args: BudgetRpcs["check_budget_for_dispatch"]["Args"]) {
  return callBudgetRpc(client, "check_budget_for_dispatch", args);
}

export function authorizeBudgetWorker(client: SupabaseClient<Database>, args: BudgetRpcs["authorize_budget_worker"]["Args"]) {
  return callBudgetRpc(client, "authorize_budget_worker", args);
}

export function completeBudgetWorker(client: SupabaseClient<Database>, args: BudgetRpcs["complete_budget_worker"]["Args"]) {
  return callBudgetRpc(client, "complete_budget_worker", args);
}

export function inspectBudgetWorker(client: SupabaseClient<Database>, args: BudgetRpcs["inspect_budget_worker"]["Args"]) {
  return callBudgetRpc(client, "inspect_budget_worker", args);
}

export function allowance() {
  return positiveTokenCount(process.env.AI_DESIGN_BUDGET_TOKENS);
}

export function positiveTokenCount(value: unknown) {
  if (!/^\d+$/.test(String(value))) return 0;
  const tokens = Number(value);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : 0;
}

interface ResponsesConfig {
  aiProvider: string;
  aiModel: string;
  aiApiKey: string;
  providerBaseUrl: string;
  planningInputTokenBound: string | number;
  aiMaxOutputTokens: string | number;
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
  config: ResponsesConfig,
  client: SupabaseClient<Database>,
  id: string,
  owner: string,
  stage: "analysis" | "clarification" | "implementation" | "verification",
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
        [undefined, "auto", "low", "high", "original"].includes(value.detail);
    }
    return value;
  });
  const endpoint = providerEndpoint(config.providerBaseUrl, "responses");
  const supported = validImages && imageCount <= 1500 && boundedInput && config.aiProvider === "responses" &&
    !!config.aiModel.trim() &&
    body.model === config.aiModel &&
    !!config.aiApiKey.trim() &&
    Object.keys(body).every((key) => keys.has(key)) &&
    (!body.service_tier || body.service_tier === "default") &&
    (!body.store || body.store === false) &&
    (!tools || (Array.isArray(tools) && tools.every(supportedTool))) &&
    (body.stream === undefined || typeof body.stream === "boolean") &&
    (body.max_output_tokens === undefined || (Number.isSafeInteger(body.max_output_tokens) && Number(body.max_output_tokens) >= 16));
  const limit = allowance();
  const inputBound = positiveTokenCount(config.planningInputTokenBound);
  const outputCap = positiveTokenCount(config.aiMaxOutputTokens);
  if (!supported || !endpoint || !inputBound || outputCap < 16) {
    await stopBudget(client, { p_id: id, p_owner: owner, p_reason: (!inputBound || outputCap < 16) ? "invalid_configuration" : "unsupported_provider" });
    throw budgetStop();
  }
  const stream = body.stream === true;
  return budgetWorkerCall(
    client, id, owner, stage, workerScope, limit, inputBound,
    Math.min(Number(body.max_output_tokens ?? outputCap), outputCap), stream,
    (admittedOutput, requestId) => request(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(300_000),
      headers: { Authorization: `Bearer ${config.aiApiKey}`, "Content-Type": "application/json", "X-Client-Request-Id": requestId },
      body: JSON.stringify({ ...body, service_tier: "default", max_output_tokens: admittedOutput, store: false, truncation: "disabled" }),
    }),
    (bytes) => responsesUsage(bytes, stream, config.aiModel),
  );
}

export function readStreamEvents(bytes: Buffer) {
  return bytes.toString("utf8").split(/\r?\n\r?\n/).flatMap((block) => {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
    if (!data || data === "[DONE]") return [];
    const event = JSON.parse(data);
    const name = block.split(/\r?\n/).find((line) => line.startsWith("event:"))?.slice(6).trim();
    if (name && name !== event.type) throw new Error("Inconsistent stream event");
    return [event];
  });
}

function responsesUsage(bytes: Buffer, stream: boolean, model: string) {
  let result;
  if (stream) {
    const events = readStreamEvents(bytes);
    const terminals = events.filter((item) => ["response.completed", "response.incomplete", "response.failed"].includes(item.type));
    if (terminals.length !== 1 || events.at(-1) !== terminals[0] || events.some((item) => item.type === "error")) throw new Error("Unknown stream usage");
    const terminal = terminals[0].response;
    if (terminals[0].type !== `response.${terminal?.status}` ||
      events.some((item) => (item.response && item.response.id !== terminal?.id) || (item.response_id !== undefined && item.response_id !== terminal?.id)))
      throw new Error("Inconsistent stream usage");
    result = terminal;
  } else result = JSON.parse(bytes.toString("utf8"));
  const usage = result?.usage;
  if (!result || !matchesResponseModel(model, result.model) ||
    result.service_tier !== "default" || typeof result.id !== "string" || !result.id.trim() ||
    !["completed", "incomplete", "failed"].includes(result.status) || !usage ||
    ![usage.input_tokens, usage.output_tokens, usage.total_tokens, usage.input_tokens_details?.cached_tokens].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    usage.total_tokens !== usage.input_tokens + usage.output_tokens ||
    usage.input_tokens_details.cached_tokens > usage.input_tokens ||
    (usage.output_tokens_details?.reasoning_tokens !== undefined &&
      (!Number.isSafeInteger(usage.output_tokens_details.reasoning_tokens) || usage.output_tokens_details.reasoning_tokens < 0 || usage.output_tokens_details.reasoning_tokens > usage.output_tokens))) throw new Error("Unknown usage");
  return {
    input: usage.input_tokens,
    cached: usage.input_tokens_details.cached_tokens,
    output: usage.output_tokens,
  };
}

export async function budgetWorkerCall(
  client: SupabaseClient<Database>,
  id: string,
  owner: string,
  stage: "analysis" | "clarification" | "implementation" | "verification",
  workerScope: string | undefined,
  limit: number,
  inputBound: number,
  requestedOutput: number,
  stream: boolean,
  send: (output: number, requestId: string) => Promise<Response>,
  readUsage: (bytes: Buffer) => { input: number; cached: number; output: number },
): Promise<Response> {
  const requestId = randomUUID();
  const admitted = await reserveBudget(client, {
    p_id: id,
    p_owner: owner,
    p_allowance: limit,
    p_input_bound: inputBound,
    p_request_id: requestId,
    p_stage: stage,
    p_worker_scope: workerScope,
    p_max_output_tokens: requestedOutput,
  });
  if (admitted.state !== "reserved") throw budgetStop();
  try {
    const admittedOutput = admitted.max_output_tokens;
    if (typeof admittedOutput !== "number" || !Number.isSafeInteger(admittedOutput) || admittedOutput < 16 || admittedOutput > requestedOutput) {
      throw new Error("Invalid reserved output limit");
    }
    const upstream = await send(admittedOutput, requestId);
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
    const usage = readUsage(bytes);
    const settled = await settleBudget(client, {
      p_id: id,
      p_owner: owner,
      p_request_id: requestId,
      p_input_tokens: usage.input,
      p_cached_tokens: usage.cached,
      p_output_tokens: usage.output,
    });
    if (settled.state !== "settled") throw new Error("Unsettled usage");
    return new Response(bytes, { headers: { "content-type": stream ? "text/event-stream" : "application/json" } });
  } catch {
    await markBudgetUsageUncertain(client, { p_id: id, p_owner: owner, p_request_id: requestId });
    throw budgetStop();
  }
}
