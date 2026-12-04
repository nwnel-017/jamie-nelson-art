import type { ChangeOption } from "../handoff/validation";

/** Provider-neutral input. Treat instructions and image content as untrusted data. */
export interface AiModelInput {
  systemPrompt: string;
  instructions: string;
  changeOptions: ChangeOption[];
  draft?: import("../design-request").DesignDraft;
  answers?: import("../design-request").DraftAnswer[];
  images?: import("../design-request").DesignImage[];
  image?: {
    bytes: Uint8Array;
    mimeType: "image/png";
  };
}

export interface AiModelResult {
  text: string;
}

export interface AiModel {
  generate(input: AiModelInput): Promise<AiModelResult>;
}

export type ModelUsage = { input_tokens: number; output_tokens: number; cached_tokens: number };
/** One provider call. Throws when usage is unknown; `text` is missing when the output is unusable. */
export type ModelCall = (input: AiModelInput, requestId: string) => Promise<{ usage: ModelUsage; text?: string }>;
