import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createEvent } from "h3";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { createClient } from "@supabase/supabase-js";
import {
  serverSupabaseServiceRole,
  serverSupabaseUser,
} from "#supabase/server";
import handler from "../../../server/api/agent/preview-discard.post";
import getStatus from "../../../server/api/agent/preview-discard.get";

vi.mock("#supabase/server", () => ({
  serverSupabaseServiceRole: vi.fn(),
  serverSupabaseUser: vi.fn(),
}));

const designId = "12345678-1234-4234-8234-123456789abc";
const artistId = "22345678-1234-4234-8234-123456789abc";
const head = "b".repeat(40);
const branch = `agent/design-${designId}`;
const config = {
  public: { admin: "artist@example.test", isVercelPreview: true },
  planningGithubToken: "test-token",
  planningRepository: "owner/repo",
  planningRepositoryId: "123",
  planningWorkflowRef: "master",
  planningSourceRef: "master",
  planningBackendUrl: "https://backend.example",
};

const github = vi.fn();
const database = vi.fn();
const publication = {
  pr_number: 17,
  head,
  discarded_at: null,
  revision_active: false,
};
const pullRequest = {
  state: "open",
  merged: false,
  head: {
    ref: branch,
    sha: head,
    repo: { full_name: config.planningRepository },
  },
};

beforeEach(() => {
  vi.stubGlobal("useRuntimeConfig", () => config);
  vi.stubGlobal("fetch", github);
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("VERCEL_GIT_COMMIT_REF", branch);
  vi.stubEnv("VERCEL_GIT_COMMIT_SHA", head);
  vi.mocked(serverSupabaseUser).mockResolvedValue({
    sub: artistId,
    email: config.public.admin,
  } as never);
  vi.mocked(serverSupabaseServiceRole).mockReturnValue(
    createClient("http://localhost:54321", "test-key", {
      global: { fetch: database },
    }),
  );
  database.mockImplementation(async (url: string) =>
    Response.json(
      url.endsWith("/get_design_publication") ? publication : "recorded",
    ),
  );
  github.mockImplementation(async (url: string) =>
    Response.json(
      url.endsWith("/pulls/17") ? pullRequest : { workflow_run_id: 123 },
    ),
  );
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function request() {
  const req = new IncomingMessage(new Socket());
  req.headers = { "content-type": "application/json" };
  req.push("{}");
  req.push(null);
  return handler(createEvent(req, new ServerResponse(req)));
}

test("only the artist can discard from a design preview", async () => {
  vi.mocked(serverSupabaseUser).mockResolvedValueOnce(null);
  await expect(request()).rejects.toMatchObject({ statusCode: 401 });
  vi.mocked(serverSupabaseUser).mockResolvedValueOnce({
    email: "other@example.test",
  } as never);
  await expect(request()).rejects.toMatchObject({ statusCode: 403 });
  vi.stubEnv("VERCEL_ENV", "production");
  await expect(request()).rejects.toMatchObject({ statusCode: 404 });
  expect(database).not.toHaveBeenCalled();
  expect(github).not.toHaveBeenCalled();
});

test("records the artist's discard before dispatching cleanup", async () => {
  await expect(request()).resolves.toEqual({ state: "queued" });
  const record = database.mock.calls.findIndex(([url]) =>
    url.endsWith("/begin_design_discard"),
  );
  const dispatch = github.mock.calls.findIndex(([url]) =>
    url.endsWith("/cleanup-design.yml/dispatches"),
  );
  expect(record).toBeGreaterThanOrEqual(0);
  expect(dispatch).toBeGreaterThanOrEqual(0);
  expect(JSON.parse(database.mock.calls[record]![1].body)).toEqual({
    p_design_id: designId,
    p_head: head,
    p_artist_id: artistId,
  });
  expect(github.mock.invocationCallOrder[dispatch]).toBeGreaterThan(
    database.mock.invocationCallOrder[record]!,
  );
  expect(JSON.parse(github.mock.calls[dispatch]![1].body)).toEqual({
    ref: "master",
    inputs: { design_id: designId },
  });
});

test("an older preview or a merged pull request cannot start cleanup", async () => {
  vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "a".repeat(40));
  await expect(request()).rejects.toMatchObject({
    statusCode: 409,
    statusMessage: expect.stringMatching(/latest preview/),
  });
  expect(github).not.toHaveBeenCalled();
  vi.stubEnv("VERCEL_GIT_COMMIT_SHA", head);
  github.mockResolvedValueOnce(
    Response.json({ ...pullRequest, state: "closed", merged: true }),
  );
  await expect(request()).rejects.toMatchObject({ statusCode: 409 });
  expect(github).toHaveBeenCalledTimes(1);
});

test("does not dispatch while a revision is active or after a discard was recorded", async () => {
  database
    .mockResolvedValueOnce(Response.json(publication))
    .mockResolvedValueOnce(Response.json("busy"));
  await expect(request()).rejects.toMatchObject({
    statusCode: 409,
    statusMessage: expect.stringMatching(/finish/),
  });
  expect(github).toHaveBeenCalledTimes(1);
  database.mockResolvedValueOnce(
    Response.json({ ...publication, discarded_at: "2026-12-11T00:00:00Z" }),
  );
  await expect(request()).rejects.toMatchObject({
    statusCode: 409,
    data: { code: "DISCARD_NEEDS_REVIEW" },
  });
  expect(github).toHaveBeenCalledTimes(1);
});

test("a failed dispatch leaves the recorded discard for the developer", async () => {
  github
    .mockResolvedValueOnce(Response.json(pullRequest))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(request()).rejects.toMatchObject({
      statusCode: 503,
      data: { code: "DISCARD_NEEDS_REVIEW" },
    });
    expect(database).toHaveBeenCalledTimes(2);
  } finally {
    log.mockRestore();
  }
});

test("a revision that is publishing blocks discard before checking the GitHub head", async () => {
  database.mockResolvedValueOnce(
    Response.json({ ...publication, revision_active: true }),
  );
  await expect(request()).rejects.toMatchObject({
    statusCode: 409,
    statusMessage: expect.stringMatching(/finish/),
  });
  expect(github).not.toHaveBeenCalled();
});

test("older previews provide the branch preview link and merged previews are ineligible", async () => {
  const req = new IncomingMessage(new Socket());
  const event = createEvent(req, new ServerResponse(req));
  vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "a".repeat(40));
  vi.stubEnv("VERCEL_BRANCH_URL", "portfolio-git-design.vercel.app");
  await expect(getStatus(event)).resolves.toEqual({
    state: "stale",
    latestUrl: "https://portfolio-git-design.vercel.app",
  });
  vi.stubEnv("VERCEL_GIT_COMMIT_SHA", head);
  github.mockResolvedValueOnce(
    Response.json({ ...pullRequest, state: "closed", merged: true }),
  );
  await expect(getStatus(event)).resolves.toEqual({ state: "unavailable" });
});
