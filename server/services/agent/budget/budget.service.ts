import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "#types/supabase/database";
import { HandoffError } from "@server/utils/agent/http/errors";

export const budgetStopMessage =
  "Design update stopped because its spending allowance is exhausted or uncertain. Your progress has been kept. Contact the developer.";
export function budgetStop() {
  return new HandoffError(422, budgetStopMessage, "BUDGET_STOP");
}

type BudgetRpcs = Pick<Database["public"]["Functions"],
  | "reserve_budget" | "settle_budget" | "stop_budget" | "inspect_budget"
  | "mark_budget_usage_uncertain" | "charge_failed_budget_call"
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

export function allowance() {
  return positiveTokenCount(process.env.AI_DESIGN_BUDGET_TOKENS);
}

export function positiveTokenCount(value: unknown) {
  if (!/^\d+$/.test(String(value))) return 0;
  const tokens = Number(value);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : 0;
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

export async function budgetCall<Result>(
  client: SupabaseClient<Database>,
  id: string,
  owner: string,
  stage: "analysis" | "clarification" | "implementation",
  { inputTokens, maxOutput, minOutput = 16 }: { inputTokens: number; maxOutput: number; minOutput?: number },
  send: (output: number) => Promise<{ result: Result; outputTokens: number; cachedTokens?: number }>,
): Promise<Result> {
  const requestId = randomUUID();
  const admitted = await reserveBudget(client, {
    p_id: id,
    p_owner: owner,
    p_allowance: allowance(),
    p_input_bound: inputTokens,
    p_request_id: requestId,
    p_stage: stage,
    p_max_output_tokens: maxOutput,
    p_min_output_tokens: minOutput,
  });
  if (admitted.state !== "reserved") throw budgetStop();
  const outputCap = admitted.max_output_tokens;
  if (typeof outputCap !== "number" || !Number.isSafeInteger(outputCap) || outputCap < minOutput || outputCap > maxOutput)
    throw budgetStop();

  let result;
  try {
    result = await send(outputCap);
    if (!Number.isSafeInteger(result.outputTokens) || result.outputTokens < 0 || result.outputTokens > outputCap)
      throw new Error("Invalid Claude output usage");
  } catch {
    const settled = await callBudgetRpc(client, "charge_failed_budget_call", {
      p_id: id,
      p_owner: owner,
      p_request_id: requestId,
    });
    if (settled.state !== "settled") throw budgetStop();
    throw new HandoffError(502, "Claude did not return usable usage. The full call allowance was charged.");
  }

  const settled = await settleBudget(client, {
    p_id: id,
    p_owner: owner,
    p_request_id: requestId,
    p_input_tokens: inputTokens,
    p_cached_tokens: Math.min(inputTokens, result.cachedTokens ?? 0),
    p_output_tokens: result.outputTokens,
  });
  if (settled.state !== "settled") throw budgetStop();
  return result.result;
}
