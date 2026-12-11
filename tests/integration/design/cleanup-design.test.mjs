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

const publication = {
  pr_number: 17,
  head,
  discarded_at: "2026-12-11T00:00:00Z",
};

const openPr = {
  state: "open",
  merged: false,
  head: { ref: branch, sha: head, repo: { full_name: env.GITHUB_REPOSITORY } },
  base: { repo: { full_name: env.GITHUB_REPOSITORY } },
};
const closedPr = { ...openPr, state: "closed" };
const ref = `refs/heads/${branch}`;

function fixture() {
  const loadPublication = vi.fn(() => Response.json([publication]));
  const loadPr = vi.fn(() => Response.json(openPr));
  const closePr = vi.fn(() => {
    loadPr.mockImplementation(() => Response.json(closedPr));
    return Response.json(closedPr);
  });
  const loadBranch = vi.fn(() => Response.json({ ref, object: { sha: head } }));
  const removeBranch = vi.fn(async () => {
    loadBranch.mockImplementation(() => new Response(null, { status: 404 }));
  });

  async function fetch(input, init) {
    const url = new URL(input);
    const request = `${init.method ?? "GET"} ${url.origin}${url.pathname}`;
    switch (request) {
      case `POST ${env.SUPABASE_URL}/rest/v1/rpc/get_design_publication`:
        expect(init.headers.apikey).toBe(env.SUPABASE_SERVICE_ROLE_KEY);
        expect(JSON.parse(init.body)).toEqual({ p_design_id: designId });
        return loadPublication();
      case "GET https://api.github.com/repos/owner/repo/pulls/17":
        return loadPr();
      case "PATCH https://api.github.com/repos/owner/repo/pulls/17":
        expect(JSON.parse(init.body)).toEqual({ state: "closed" });
        return closePr();
      case `GET https://api.github.com/repos/owner/repo/git/ref/heads/${branch}`:
        return loadBranch();
      default:
        throw new Error(`Unexpected request ${request}`);
    }
  }

  return {
    run: () => cleanupDesign(env, fetch, removeBranch),
    loadPublication,
    loadPr,
    closePr,
    loadBranch,
    removeBranch,
  };
}

test("a recorded discard closes its PR before deleting its branch and can be rerun", async () => {
  const { run, closePr, removeBranch } = fixture();
  closePr.mockReturnValueOnce(
    new Response(null, {
      status: 403,
      headers: { "retry-after": "0", "x-ratelimit-remaining": "42" },
    }),
  );

  await run();
  await run();

  expect(closePr).toHaveBeenCalledTimes(2);
  expect(removeBranch).toHaveBeenCalledExactlyOnceWith(
    env.GITHUB_REPOSITORY,
    ref,
    head,
  );
  const secondCloseAttempt = closePr.mock.invocationCallOrder[1];
  const firstDeletionAttempt = removeBranch.mock.invocationCallOrder[0];
  expect(secondCloseAttempt).toBeLessThan(firstDeletionAttempt);
});

test.each([
  ["a merged PR", { ...closedPr, merged: true }],
  [
    "a different PR head",
    { ...openPr, head: { ...openPr.head, sha: "c".repeat(40) } },
  ],
])("leaves %s and its branch alone", async (_reason, pr) => {
  const { run, loadPr, closePr, removeBranch } = fixture();
  loadPr.mockReturnValueOnce(Response.json(pr));

  await expect(run()).rejects.toThrow(/merged or does not match/i);
  expect(closePr).not.toHaveBeenCalled();
  expect(removeBranch).not.toHaveBeenCalled();
});

test("leaves the PR and branch alone when the design was not discarded", async () => {
  const { run, loadPublication, closePr, removeBranch } = fixture();
  loadPublication.mockReturnValueOnce(
    Response.json([{ ...publication, discarded_at: null }]),
  );

  await expect(run()).rejects.toThrow(/a recorded discard/i);
  expect(closePr).not.toHaveBeenCalled();
  expect(removeBranch).not.toHaveBeenCalled();
});

test("one branch deletion retry can fail and a rerun resumes from the closed PR", async () => {
  const { run, closePr, removeBranch } = fixture();
  const unavailable = new Error("Branch removal unavailable");
  removeBranch
    .mockRejectedValueOnce(unavailable)
    .mockRejectedValueOnce(unavailable);

  await expect(run()).rejects.toThrow(/could not remove the generated branch/i);
  expect(removeBranch).toHaveBeenCalledTimes(2);
  await run();
  expect(closePr).toHaveBeenCalledTimes(1);
  expect(removeBranch).toHaveBeenCalledTimes(3);
});

test("missing settings stop cleanup before any provider calls", async () => {
  const fetch = vi.fn();
  const removeBranch = vi.fn();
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

test("a concurrent push prevents branch deletion and retry", async () => {
  const { run, loadBranch, removeBranch } = fixture();
  loadBranch
    .mockReturnValueOnce(Response.json({ ref, object: { sha: head } }))
    .mockReturnValueOnce(
      Response.json({ ref, object: { sha: "c".repeat(40) } }),
    );
  removeBranch.mockRejectedValueOnce(new Error("Stale branch lease"));

  await expect(run()).rejects.toThrow(/branch has advanced/i);
  expect(removeBranch).toHaveBeenCalledExactlyOnceWith(
    env.GITHUB_REPOSITORY,
    ref,
    head,
  );
});
