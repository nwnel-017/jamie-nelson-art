import { afterEach, expect, test, vi } from "vitest";
import { createEvent } from "h3";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { createClient } from "@supabase/supabase-js";
import handler from "../../../server/api/agent/preview-feedback.post";
import {
  serverSupabaseServiceRole,
  serverSupabaseUser,
} from "#supabase/server";

vi.mock("#supabase/server", () => ({
  serverSupabaseServiceRole: vi.fn(),
  serverSupabaseUser: vi.fn(),
}));

const designId = "12345678-1234-4234-8234-123456789abc";
const config = {
  public: { admin: "artist@example.test", isVercelPreview: true },
  planningGithubToken: "test-token",
  planningRepository: "owner/repo",
  planningRepositoryId: "123",
  planningWorkflowRef: "master",
  planningSourceRef: "master",
  planningBackendUrl: "https://backend.example",
  implementationModel: "claude-test",
  anthropicApiKey: "test-key",
  planningInputTokenBound: 1_050_000,
};

function request(body: unknown) {
  const req = new IncomingMessage(new Socket());
  req.headers = { "content-type": "application/json" };
  req.push(JSON.stringify(body));
  req.push(null);
  return handler(createEvent(req, new ServerResponse(req)));
}

function preview() {
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("VERCEL_GIT_COMMIT_REF", `agent/design-${designId}`);
  vi.stubGlobal("useRuntimeConfig", () => config);
  vi.mocked(serverSupabaseUser).mockResolvedValue({
    email: config.public.admin,
  } as never);
}

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("requires a design preview and the artist session before checking eligibility", async () => {
  preview();
  vi.mocked(serverSupabaseUser).mockResolvedValueOnce(null);
  await expect(request({ feedback: "Adjust the blue" })).rejects.toMatchObject({
    statusCode: 401,
  });
  vi.mocked(serverSupabaseUser).mockResolvedValueOnce({
    email: "other@example.test",
  } as never);
  await expect(request({ feedback: "Adjust the blue" })).rejects.toMatchObject({
    statusCode: 403,
  });
  await expect(request({ feedback: "  " })).rejects.toMatchObject({
    statusCode: 422,
  });
  vi.stubEnv("VERCEL_ENV", "production");
  await expect(request({ feedback: "Adjust the blue" })).rejects.toMatchObject({
    statusCode: 404,
  });
  expect(serverSupabaseServiceRole).not.toHaveBeenCalled();
});

test("feedback is built from the design branch tip and dispatched with the new job", async () => {
  preview();
  const jobId = "22345678-1234-4234-8234-123456789abc";
  const tip = "b".repeat(40);
  const database = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ state: "created", job_id: jobId }))
    .mockResolvedValue(Response.json(null));
  const github = vi
    .fn()
    .mockResolvedValueOnce(Response.json({
      ref: `refs/heads/agent/design-${designId}`,
      object: { sha: tip },
    }))
    .mockResolvedValueOnce(Response.json({ workflow_run_id: 456 }));
  vi.stubGlobal("fetch", github);
  vi.mocked(serverSupabaseServiceRole).mockReturnValue(
    createClient("http://localhost:54321", "test-key", {
      global: { fetch: database },
    }),
  );

  await expect(request({ feedback: "Adjust the blue" })).resolves.toEqual({
    state: "received",
  });
  expect(String(github.mock.calls[0]![0])).toBe(
    `https://api.github.com/repos/owner/repo/git/ref/heads/agent/design-${designId}`,
  );
  expect(JSON.parse(database.mock.calls[0]![1].body)).toEqual({
    p_design_id: designId,
    p_repository_sha: tip,
    p_feedback: "Adjust the blue",
  });
  expect(JSON.parse(github.mock.calls[1]![1].body).inputs).toMatchObject({
    job_id: jobId,
    design_id: designId,
  });
  expect(String(database.mock.calls[1]![0])).toMatch(/record_technical_design_job_dispatch/);
});

test("feedback past the revision limit goes to developer review without a workflow", async () => {
  preview();
  const database = vi.fn().mockResolvedValue(Response.json({ state: "manual_review" }));
  const github = vi.fn().mockResolvedValueOnce(Response.json({
    ref: `refs/heads/agent/design-${designId}`,
    object: { sha: "b".repeat(40) },
  }));
  vi.stubGlobal("fetch", github);
  vi.mocked(serverSupabaseServiceRole).mockReturnValue(
    createClient("http://localhost:54321", "test-key", {
      global: { fetch: database },
    }),
  );

  await expect(request({ feedback: "Another change" })).resolves.toEqual({
    state: "manual_review",
  });
  // Only the branch tip lookup reaches GitHub; no workflow is dispatched.
  expect(github).toHaveBeenCalledTimes(1);
  expect(database).toHaveBeenCalledTimes(1);
});
