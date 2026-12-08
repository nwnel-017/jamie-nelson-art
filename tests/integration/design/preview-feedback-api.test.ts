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
const head = "a".repeat(40);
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
  vi.stubEnv("VERCEL_GIT_COMMIT_SHA", head);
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

test("requires the artist session and the exact preview commit before checking eligibility", async () => {
  preview();
  vi.mocked(serverSupabaseUser).mockResolvedValueOnce(null);
  await expect(
    request({ head, feedback: "Adjust the blue" }),
  ).rejects.toMatchObject({ statusCode: 401 });
  vi.mocked(serverSupabaseUser).mockResolvedValueOnce({
    email: "other@example.test",
  } as never);
  await expect(
    request({ head, feedback: "Adjust the blue" }),
  ).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    request({ head: "b".repeat(40), feedback: "Adjust the blue" }),
  ).rejects.toMatchObject({ statusCode: 409 });
  await expect(request({ head, feedback: "  " })).rejects.toMatchObject({
    statusCode: 422,
  });
  vi.stubEnv("VERCEL_ENV", "production");
  await expect(
    request({ head, feedback: "Adjust the blue" }),
  ).rejects.toMatchObject({ statusCode: 404 });
  expect(serverSupabaseServiceRole).not.toHaveBeenCalled();
});

test("the live same-repository PR head must match before feedback is recorded", async () => {
  preview();
  const database = vi.fn(async () =>
    Response.json({ state: "available", pr_number: 17 }),
  );
  const github = vi.fn(async () =>
    Response.json({
      state: "open",
      head: {
        ref: `agent/design-${designId}`,
        sha: "b".repeat(40),
        repo: { full_name: "owner/repo" },
      },
    }),
  );
  vi.stubGlobal("fetch", github);
  vi.mocked(serverSupabaseServiceRole).mockReturnValue(
    createClient("http://localhost:54321", "test-key", {
      global: { fetch: database },
    }),
  );

  await expect(
    request({ head, feedback: "Adjust the blue" }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(github).toHaveBeenCalledOnce();
  expect(database).toHaveBeenCalledOnce();
});

test("a PR that advances during reservation fails the revision without dispatching", async () => {
  preview();
  const jobId = "22345678-1234-4234-8234-123456789abc";
  const database = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ state: "available", pr_number: 17 }))
    .mockResolvedValueOnce(Response.json({ state: "created", job_id: jobId }))
    .mockResolvedValue(Response.json(null));
  const pr = (sha: string) =>
    Response.json({
      state: "open",
      head: {
        ref: `agent/design-${designId}`,
        sha,
        repo: { full_name: "owner/repo" },
      },
    });
  const github = vi
    .fn()
    .mockResolvedValueOnce(pr(head))
    .mockResolvedValueOnce(pr("b".repeat(40)));
  vi.stubGlobal("fetch", github);
  vi.mocked(serverSupabaseServiceRole).mockReturnValue(
    createClient("http://localhost:54321", "test-key", {
      global: { fetch: database },
    }),
  );

  await expect(
    request({ head, feedback: "Adjust the blue" }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(github).toHaveBeenCalledTimes(2);
  expect(database).toHaveBeenCalledTimes(3);
  expect(String(database.mock.calls[2]![0])).toMatch(/record_technical_design_job_dispatch/);
});
