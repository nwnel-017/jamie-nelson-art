import { HandoffError } from "../http/errors";

const messagesUrl = "https://api.anthropic.com/v1/messages";

const countingFields = [
  "model", "messages", "system", "tools", "tool_choice", "thinking",
  "cache_control", "context_management", "output_config",
];

export function anthropicHeaders(apiKey: string, beta?: string) {
  return {
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
    ...(beta ? { "anthropic-beta": beta } : {}),
  };
}

export async function countInputTokens(
  body: Record<string, unknown>,
  headers: HeadersInit,
  request: typeof fetch = fetch,
) {
  const input = Object.fromEntries(countingFields.filter((field) => field in body)
    .map((field) => [field, body[field]]));
  try {
    const response = await request(`${messagesUrl}/count_tokens`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(45_000),
      headers, body: JSON.stringify(input),
    });
    if (!response.ok) throw new Error("Claude token counting failed");
    const { input_tokens: tokens } = await response.json();
    if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens <= 0)
      throw new Error("Invalid Claude input count");
    return tokens;
  } catch {
    throw new HandoffError(502, "Could not count Claude input tokens. Please try again.");
  }
}

export function sendClaudeMessage(
  body: Record<string, unknown>,
  headers: HeadersInit,
  timeout: number,
  request: typeof fetch = fetch,
) {
  return request(messagesUrl, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(timeout),
    headers, body: JSON.stringify(body),
  });
}
