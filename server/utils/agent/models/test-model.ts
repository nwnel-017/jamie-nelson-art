import type { AiModelInput } from "./ai-model";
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

/** Deterministic model for testing the full flow without an external provider. */
export function createTestModel({ needsClarification = false } = {}) {
  return async (input: AiModelInput) => {
    const usage = testModelUsage;
    if (!input.draft) return { usage, text: JSON.stringify(response) };
    const answers = input.answers ?? [];
    const text = JSON.stringify({
      response: needsClarification
        ? "Thanks for your answers. One detail still needs clarification before I can finalize the plan."
        : "Thanks, I have enough detail now. Please review the plan.",
      requirements: input.draft.requirements,
      ambiguities: needsClarification ? ["The exact target page is still unclear."] : [],
      clarifying_questions: needsClarification
        ? ["What is the exact page name or URL that should be changed?"]
        : [],
      ready: !needsClarification,
      plan: {
        steps: [
          {
            id: input.draft.plan.steps[0]?.id ?? "step-1",
            action: "Apply the requested design changes.",
            target: needsClarification
              ? null
              : (input.draft.plan.steps[0]?.target ??
                answers[0]?.answer.trim() ??
                null),
            details: [...input.draft.answers, ...answers]
              .map(({ question, answer }) => `${question} ${answer}`)
              .join("\n")
              .slice(0, 4000),
          },
        ],
      },
    });
    return { usage, text };
  };
}
