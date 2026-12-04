import { AiModelAdapter, type AiModel, type RecordModelUsage } from "./ai-model";
import type { VerificationResult } from "../design-request";

const response: VerificationResult = {
  response: "Hello! I’ll help you with this request. First, a few questions will help me complete it.",
  ready: false,
  plan: {
    steps: [
      {
        id: "step-1",
        action:
          "Apply the exported design to the requested website pages or theme.",
        target: null,
      },
    ],
  },
  requirements: [
    "Test analysis: apply the exported design to the requested website pages or theme.",
    "Keep the existing portfolio content unless a replacement is requested.",
  ],
  ambiguities: [
    "The target pages have not been specified.",
    "The desired treatment of existing content is unclear.",
    "The scope of the visual changes needs clarification.",
  ],
  clarifying_questions: [
    "Which pages should be created or updated?",
    "Should the existing text and images be kept or replaced?",
    "Which colors, fonts, or layout details from the design should be used?",
  ],
};

export const testModelUsage = { input_tokens: 5000, output_tokens: 100, cached_tokens: 0 } as const;

/** Deterministic adapter for testing the full flow without an external model. */
export function createTestModel(recordUsage?: RecordModelUsage): AiModel {
  return new AiModelAdapter(async (input) => {
    await recordUsage?.(testModelUsage);
    if (!input.draft) return JSON.stringify(response);
    const answers = input.answers ?? [];
    const vague =
      answers.length === 0 ||
      answers.some(
        ({ answer }) =>
          answer.trim().length < 4 ||
          /^(whatever|maybe|not sure|i don.t know|some pages)$/i.test(
            answer.trim(),
          ),
      );
    return JSON.stringify({
      response: vague
        ? "Thanks for your answers. One detail still needs clarification before I can finalize the plan."
        : "Thanks, I have enough detail now. Please review the plan.",
      requirements: input.draft.requirements,
      ambiguities: vague ? ["The exact target page is still unclear."] : [],
      clarifying_questions: vague
        ? ["What is the exact page name or URL that should be changed?"]
        : [],
      ready: !vague,
      plan: {
        steps: [
          {
            id: input.draft.plan.steps[0]?.id ?? "step-1",
            action: "Apply the requested design changes.",
            target: vague
              ? null
              : (input.draft.plan.steps[0]?.target ??
                answers[0]!.answer.trim()),
            details: [...input.draft.answers, ...answers]
              .map(({ question, answer }) => `${question} ${answer}`)
              .join("\n")
              .slice(0, 4000),
          },
        ],
      },
    });
  });
}
