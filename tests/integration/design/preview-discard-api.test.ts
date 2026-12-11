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

const loadPublication = vi.fn();
const recordDiscard = vi.fn();
const loadPr = vi.fn();
const dispatchCleanup = vi.fn();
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
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    if (url.endsWith("/pulls/17")) return loadPr();
    if (url.endsWith("/cleanup-design.yml/dispatches"))
      return dispatchCleanup(init);
    throw new Error(`Unexpected GitHub request ${url}`);
  });
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("VERCEL_GIT_COMMIT_REF", branch);
  vi.stubEnv("VERCEL_GIT_COMMIT_SHA", head);
  vi.mocked(serverSupabaseUser).mockResolvedValue({
    sub: artistId,
    email: config.public.admin,
  } as never);
  vi.mocked(serverSupabaseServiceRole).mockReturnValue(
    createClient("http://localhost:54321", "test-key", {
      global: {
        fetch: async (url, init) => {
          if (String(url).endsWith("/get_design_publication"))
            return loadPublication();
          if (String(url).endsWith("/begin_design_discard"))
            return recordDiscard(init);
          throw new Error(`Unexpected Supabase request ${url}`);
        },
      },
    }),
  );
  loadPublication.mockImplementation(async () => Response.json(publication));
  recordDiscard.mockImplementation(async () => Response.json("recorded"));
  loadPr.mockImplementation(async () => Response.json(pullRequest));
  dispatchCleanup.mockImplementation(async () =>
    Response.json({ workflow_run_id: 123 }),
  );
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function previewEvent() {
  const req = new IncomingMessage(new Socket());
  req.headers = { "content-type": "application/json" };
  req.push("{}");
  req.push(null);
  return createEvent(req, new ServerResponse(req));
}

const discard = () => handler(previewEvent());

test("only the artist can discard from a design preview", async () => {
  vi.mocked(serverSupabaseUser).mockResolvedValueOnce(null);
  await expect(discard()).rejects.toMatchObject({ statusCode: 401 });
  vi.mocked(serverSupabaseUser).mockResolvedValueOnce({
    email: "other@example.test",
  } as never);
  await expect(discard()).rejects.toMatchObject({ statusCode: 403 });
  vi.stubEnv("VERCEL_ENV", "production");
  await expect(discard()).rejects.toMatchObject({ statusCode: 404 });
  expect(loadPublication).not.toHaveBeenCalled();
  expect(dispatchCleanup).not.toHaveBeenCalled();
});

test("records the artist's discard before dispatching cleanup", async () => {
  await expect(discard()).resolves.toEqual({ state: "queued" });
  expect(recordDiscard).toHaveBeenCalledOnce();
  expect(dispatchCleanup).toHaveBeenCalledOnce();
  expect(recordDiscard).toHaveBeenCalledBefore(dispatchCleanup);
  expect(JSON.parse(recordDiscard.mock.calls[0]![0].body)).toEqual({
    p_design_id: designId,
    p_head: head,
    p_artist_id: artistId,
  });
  expect(JSON.parse(dispatchCleanup.mock.calls[0]![0].body)).toEqual({
    ref: "master",
    inputs: { design_id: designId },
  });
});

test("an older preview cannot start cleanup", async () => {
  vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "a".repeat(40));
  await expect(discard()).rejects.toMatchObject({
    statusCode: 409,
    statusMessage: expect.stringMatching(/latest preview/),
  });
  expect(recordDiscard).not.toHaveBeenCalled();
  expect(dispatchCleanup).not.toHaveBeenCalled();
});

test("a merged pull request cannot start cleanup", async () => {
  loadPr.mockResolvedValueOnce(
    Response.json({ ...pullRequest, state: "closed", merged: true }),
  );
  await expect(discard()).rejects.toMatchObject({ statusCode: 409 });
  expect(recordDiscard).not.toHaveBeenCalled();
  expect(dispatchCleanup).not.toHaveBeenCalled();
});

test("does not dispatch if a revision starts before discard is recorded", async () => {
  recordDiscard.mockResolvedValueOnce(Response.json("busy"));
  await expect(discard()).rejects.toMatchObject({
    statusCode: 409,
    statusMessage: expect.stringMatching(/finish/),
  });
  expect(dispatchCleanup).not.toHaveBeenCalled();
});

test("does not dispatch again if discard was already recorded", async () => {
  loadPublication.mockResolvedValueOnce(
    Response.json({ ...publication, discarded_at: "2026-12-11T00:00:00Z" }),
  );
  await expect(discard()).rejects.toMatchObject({
    statusCode: 409,
    data: { code: "DISCARD_NEEDS_REVIEW" },
  });
  expect(recordDiscard).not.toHaveBeenCalled();
  expect(dispatchCleanup).not.toHaveBeenCalled();
});

test("a failed dispatch leaves the recorded discard for the developer", async () => {
  dispatchCleanup.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(discard()).rejects.toMatchObject({
      statusCode: 503,
      data: { code: "DISCARD_NEEDS_REVIEW" },
    });
    expect(recordDiscard).toHaveBeenCalledBefore(dispatchCleanup);
  } finally {
    log.mockRestore();
  }
});

test("a revision that is publishing blocks discard before checking the GitHub head", async () => {
  loadPublication.mockResolvedValueOnce(
    Response.json({ ...publication, revision_active: true }),
  );
  await expect(discard()).rejects.toMatchObject({
    statusCode: 409,
    statusMessage: expect.stringMatching(/finish/),
  });
  expect(loadPr).not.toHaveBeenCalled();
  expect(dispatchCleanup).not.toHaveBeenCalled();
});

test("older previews provide the branch preview link", async () => {
  vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "a".repeat(40));
  vi.stubEnv("VERCEL_BRANCH_URL", "portfolio-git-design.vercel.app");
  await expect(getStatus(previewEvent())).resolves.toEqual({
    state: "stale",
    latestUrl: "https://portfolio-git-design.vercel.app",
  });
});

test("merged previews are ineligible", async () => {
  loadPr.mockResolvedValueOnce(
    Response.json({ ...pullRequest, state: "closed", merged: true }),
  );
  await expect(getStatus(previewEvent())).resolves.toEqual({
    state: "unavailable",
  });
});
