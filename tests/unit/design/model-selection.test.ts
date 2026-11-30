import { createVerificationModel } from "../../../server/utils/agent/model-factory";
import { HandoffError } from "../../../server/utils/agent/errors";
import { test } from "vitest";
import assert from "node:assert/strict";

test("model selection rejects unsupported providers and never silently falls back from a real model", () => {
  for (const provider of ["unknown", "chat-completions"]) {
    assert.throws(
      () =>
        createVerificationModel({
          aiProvider: provider,
          aiApiKey: "",
          aiModel: "",
          aiBaseUrl: "",
        }),
      (error: unknown) =>
        error instanceof HandoffError && error.statusCode === 503,
    );
  }
});
