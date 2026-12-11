import { expect, test, vi } from "vitest";
import { cleanupDesign } from "../../../scripts/cleanup-design.mjs";

const designId = "12345678-1234-4234-8234-123456789abc";
const branch = `agent/design-${designId}`;
const head = "b".repeat(40);
const env = {
  DESIGN_ID: designId,
  GITHUB_REPOSITORY: "owner/repo",
  GH_TOKEN: "github-test",
  SUPABASE_URL: "https://project.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "supabase-test",
};

function fixture({
  merged = false,
  discarded = true,
  prHead = head,
  concurrentPush = false,
  limitCloseOnce = false,
  branchFailures = 0,
} = {}) {
  const effects = [];
  let closed = merged;
  let branchHead = head;
  const fetch = vi.fn(async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    if (url.pathname === "/rest/v1/rpc/get_design_publication") {
      expect(url.origin).toBe(env.SUPABASE_URL);
      expect(method).toBe("POST");
      expect(init.headers.apikey).toBe(env.SUPABASE_SERVICE_ROLE_KEY);
      expect(JSON.parse(init.body)).toEqual({ p_design_id: designId });
      return Response.json([
        {
          pr_number: 17,
          head,
          discarded_at: discarded ? "2026-12-11T00:00:00Z" : null,
        },
      ]);
    }
    if (url.pathname === "/repos/owner/repo/pulls/17") {
      if (method === "PATCH") {
        if (limitCloseOnce) {
          limitCloseOnce = false;
          return Response.json(
            { message: "Secondary rate limit" },
            {
              status: 403,
              headers: { "retry-after": "0", "x-ratelimit-remaining": "42" },
            },
          );
        }
        closed = true;
        effects.push("close PR");
      }
      return Response.json({
        state: closed ? "closed" : "open",
        merged,
        head: {
          ref: branch,
          sha: prHead,
          repo: { full_name: env.GITHUB_REPOSITORY },
        },
        base: { repo: { full_name: env.GITHUB_REPOSITORY } },
      });
    }
    if (url.pathname === `/repos/owner/repo/git/ref/heads/${branch}`) {
      return branchHead
        ? Response.json({
            ref: `refs/heads/${branch}`,
            object: { sha: branchHead },
          })
        : new Response(null, { status: 404 });
    }
    throw new Error(`Unexpected request ${method} ${url.pathname}`);
  });
  const removeBranch = vi.fn(async (repository, ref, expectedHead) => {
    expect(repository).toBe(env.GITHUB_REPOSITORY);
    expect(ref).toBe(`refs/heads/${branch}`);
    if (concurrentPush) branchHead = "c".repeat(40);
    if (expectedHead !== branchHead) throw new Error("Stale branch lease");
    if (branchFailures > 0) {
      branchFailures--;
      throw new Error("Branch removal unavailable");
    }
    branchHead = undefined;
    effects.push("delete branch");
  });
  return { fetch, effects, removeBranch };
}

test("a recorded discard closes its PR before deleting its branch and can be rerun", async () => {
  const { fetch, effects, removeBranch } = fixture({ limitCloseOnce: true });
  await cleanupDesign(env, fetch, removeBranch);
  await cleanupDesign(env, fetch, removeBranch);
  expect(effects).toEqual(["close PR", "delete branch"]);
});

test.each([{ merged: true }, { discarded: false }, { prHead: "c".repeat(40) }])(
  "cannot delete anything without a recorded discard and a closed unmerged PR (%j)",
  async (input) => {
    const { fetch, effects, removeBranch } = fixture(input);
    await expect(cleanupDesign(env, fetch, removeBranch)).rejects.toThrow();
    expect(effects).toEqual([]);
  },
);

test("one branch deletion retry can fail and a rerun resumes from the closed PR", async () => {
  const { fetch, effects, removeBranch } = fixture({ branchFailures: 2 });
  await expect(cleanupDesign(env, fetch, removeBranch)).rejects.toThrow(
    /could not remove the generated branch/i,
  );
  expect(effects).toEqual(["close PR"]);
  expect(removeBranch).toHaveBeenCalledTimes(2);
  await cleanupDesign(env, fetch, removeBranch);
  expect(effects).toEqual(["close PR", "delete branch"]);
});

test("missing settings stop cleanup before any provider calls", async () => {
  const { fetch, removeBranch } = fixture();
  await expect(
    cleanupDesign(
      { ...env, SUPABASE_URL: "", GH_TOKEN: undefined },
      fetch,
      removeBranch,
    ),
  ).rejects.toThrow(/GH_TOKEN, SUPABASE_URL/);
  expect(fetch).not.toHaveBeenCalled();
  expect(removeBranch).not.toHaveBeenCalled();
});

test("does not delete an advanced branch or proceed with cleanup when the deletion lease fails", async () => {
  const { fetch, effects, removeBranch } = fixture({ concurrentPush: true });
  await expect(cleanupDesign(env, fetch, removeBranch)).rejects.toThrow(
    /branch has advanced/i,
  );
  expect(effects).toEqual(["close PR"]);
});
