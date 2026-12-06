import assert from "node:assert/strict";
import { test } from "vitest";
import { HandoffError } from "../../../server/utils/agent/http/errors";
import {
  readPlanningConfig,
  type PlanningConfig,
} from "../../../server/utils/agent/github/workflow";

const config: PlanningConfig = {
  token: "test-token",
  repository: "owner/project",
  repositoryId: "123",
  workflowRef: "master",
  sourceRef: "master",
  backendUrl: "https://backend.example",
  promptVersion: "image-implementation-v1",
  model: "configured-model",
  implementationRunner: "codex",
  verificationRunner: "codex",
  verificationModel: "configured-model",
};

test("planning config fails closed and requires a dedicated HTTPS backend origin", () => {
  const runtime = {
    planningGithubToken: config.token,
    planningRepository: config.repository,
    planningRepositoryId: config.repositoryId,
    planningWorkflowRef: config.workflowRef,
    planningSourceRef: config.sourceRef,
    planningBackendUrl: config.backendUrl,
    planningCodexModel: config.model,
  };
  assert.deepEqual(readPlanningConfig(runtime), config);
  for (const update of [
    { planningGithubToken: "" },
    { planningRepositoryId: "" },
    { planningCodexModel: "" },
    { planningBackendUrl: "http://backend.example" },
    { planningBackendUrl: "https://backend.example/path" },
    { planningBackendUrl: "https://user:pass@backend.example" },
  ]) {
    assert.throws(
      () => readPlanningConfig({ ...runtime, ...update }),
      (error: unknown) =>
        error instanceof HandoffError && error.statusCode === 503,
    );
  }
});

test("implementation and verification can select different runners", () => {
  const runtime = {
    planningGithubToken: config.token,
    planningRepository: config.repository,
    planningRepositoryId: config.repositoryId,
    planningWorkflowRef: config.workflowRef,
    planningSourceRef: config.sourceRef,
    planningBackendUrl: config.backendUrl,
    planningCodexModel: config.model,
    implementationRunner: "claude-code",
    implementationModel: "claude-sonnet-4-6",
    verificationModel: "review-model",
    anthropicApiKey: "test-key",
  };
  assert.equal(readPlanningConfig(runtime).model, "claude-sonnet-4-6");
  assert.equal(readPlanningConfig(runtime).verificationModel, "review-model");
  assert.throws(() => readPlanningConfig({ ...runtime, implementationModel: "gpt-5" }));
});
