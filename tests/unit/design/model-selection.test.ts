import { createVerificationModel } from "../../../server/utils/agent/model-factory";
import { expect, test, vi } from "vitest";

test.each(["unknown", "chat-completions"])(
  "invalid %s configuration stops the budget before inference",
  async (aiProvider) => {
    vi.stubEnv("AI_DESIGN_BUDGET_USD", "5");
    try {
      const rpc = vi.fn().mockResolvedValue({ data: { state: "stopped" }, error: null });
      const request = vi.fn();
      const model = createVerificationModel(
        { aiProvider, aiApiKey: "", aiModel: "", aiBaseUrl: "" },
        { rpc } as never,
        "update",
        "owner",
        "analysis",
        request,
      );
      await expect(model.generate({ systemPrompt: "JSON", instructions: "test", changeOptions: [] }))
        .rejects.toMatchObject({ code: "BUDGET_STOP" });
      expect(rpc).toHaveBeenCalledWith("design_budget_action", expect.objectContaining({
        p_action: "stop",
        p_payload: { reason: "unsupported_provider" },
      }));
      expect(request).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
