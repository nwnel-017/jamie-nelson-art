import { expect, test, vi } from "vitest";
import { cleanupDesign } from "../../../scripts/cleanup-design.mjs";

const designId = "12345678-1234-4234-8234-123456789abc";
const imageId = "22345678-1234-4234-8234-123456789abc";
const branch = `agent/design-${designId}`;
const head = "b".repeat(40);
const env = {
  DESIGN_ID: designId,
  GITHUB_REPOSITORY: "owner/repo",
  GITHUB_REPOSITORY_ID: "123",
  GH_TOKEN: "github-test",
  VERCEL_TOKEN: "vercel-test",
  VERCEL_PROJECT_ID: "prj_123",
  VERCEL_TEAM_ID: "team_123",
  SUPABASE_URL: "https://project.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "supabase-test",
};

function fixture({
  merged = false,
  discarded = true,
  prHead = head,
  concurrentPush = false,
  limitCloseOnce = false,
} = {}) {
  const effects = [];
  let closed = merged;
  let branchHead = head;
  let clarificationExists = true;
  let exportExists = true;
  const deployments = new Set(["dpl_old", "dpl_latest"]);
  const tempFailures = new Map();
  const fetch = vi.fn(async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const failure = `${method} ${url.pathname}`;
    const failures = tempFailures.get(failure) ?? 0;
    if (failures > 0) {
      tempFailures.set(failure, failures - 1);
      return new Response(null, { status: 503 });
    }

    if (url.pathname === "/rest/v1/rpc/get_design_publication") {
      return Response.json({
        pr_number: 17,
        head,
        design_image: `${env.SUPABASE_URL}/storage/v1/object/public/website_designs/${imageId}.png`,
        discarded_at: discarded ? "2026-12-11T00:00:00Z" : null,
      });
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
    if (url.pathname === "/v7/deployments") {
      expect(url.searchParams.get("projectId")).toBe(env.VERCEL_PROJECT_ID);
      expect(url.searchParams.get("branch")).toBe(branch);
      expect(url.searchParams.get("teamId")).toBe(env.VERCEL_TEAM_ID);
      const older = url.searchParams.has("until");
      const id = older ? "dpl_old" : "dpl_latest";
      const preview = {
        projectId: env.VERCEL_PROJECT_ID,
        target: null,
        gitSource: { type: "github", ref: branch, repoId: 123 },
      };
      const matching = older
        ? { ...preview, target: "staging" }
        : { ...preview, target: undefined };
      return Response.json({
        deployments: [
          ...(deployments.has(id) ? [{ ...matching, uid: id }] : []),
          { ...preview, id: "dpl_prod", target: "production" },
          { ...preview, id: "dpl_other_project", projectId: "prj_other" },
          {
            ...preview,
            id: "dpl_other_branch",
            gitSource: { ...preview.gitSource, ref: "master" },
          },
        ],
        pagination: { next: older ? null : 123 },
      });
    }
    if (url.pathname.startsWith("/v13/deployments/") && method === "DELETE") {
      const id = url.pathname.split("/").at(-1);
      expect(deployments.has(id)).toBe(true);
      deployments.delete(id);
      effects.push(`delete ${id}`);
      return Response.json({ uid: id, state: "DELETED" });
    }
    if (url.pathname === "/storage/v1/object/list/design_images") {
      expect(JSON.parse(init.body).prefix).toBe(designId);
      return Response.json(
        clarificationExists ? [{ name: `${imageId}.jpeg` }] : [],
      );
    }
    if (url.pathname.startsWith("/storage/v1/object/") && method === "DELETE") {
      const bucket = url.pathname.split("/").at(-1);
      const { prefixes } = JSON.parse(init.body);
      if (bucket === "website_designs") {
        expect(prefixes).toEqual([`${imageId}.png`]);
        if (!exportExists) return Response.json([]);
        exportExists = false;
      } else {
        expect(bucket).toBe("design_images");
        expect(prefixes).toEqual([`${designId}/${imageId}.jpeg`]);
        clarificationExists = false;
      }
      effects.push(`remove ${bucket}`);
      return Response.json(prefixes.map((name) => ({ name })));
    }
    throw new Error(`Unexpected request ${method} ${url.pathname}`);
  });
  const removeBranch = vi.fn(async (repository, ref, expectedHead) => {
    expect(repository).toBe(env.GITHUB_REPOSITORY);
    expect(ref).toBe(`refs/heads/${branch}`);
    if (concurrentPush) branchHead = "c".repeat(40);
    if (expectedHead !== branchHead) throw new Error("Stale branch lease");
    branchHead = undefined;
    effects.push("delete branch");
  });
  return { fetch, effects, tempFailures, removeBranch };
}

test("a recorded discard closes its PR before removing only its generated artifacts", async () => {
  const { fetch, effects, removeBranch } = fixture();
  await cleanupDesign(env, fetch, removeBranch);
  expect(effects).toEqual([
    "close PR",
    "delete branch",
    "delete dpl_latest",
    "delete dpl_old",
    "remove website_designs",
    "remove design_images",
  ]);
});

test.each([{ merged: true }, { discarded: false }, { prHead: "c".repeat(40) }])(
  "cannot delete anything without a recorded discard and a closed unmerged PR (%j)",
  async (input) => {
    const { fetch, effects, removeBranch } = fixture(input);
    await expect(cleanupDesign(env, fetch, removeBranch)).rejects.toThrow();
    expect(effects).toEqual([]);
  },
);

test("retries a temporary failure once and can safely rerun after partial cleanup", async () => {
  const { fetch, effects, tempFailures, removeBranch } = fixture({
    limitCloseOnce: true,
  });
  tempFailures.set("DELETE /v13/deployments/dpl_old", 2);
  await expect(cleanupDesign(env, fetch, removeBranch)).rejects.toThrow(
    /preview deployments/i,
  );
  expect(tempFailures.get("DELETE /v13/deployments/dpl_old")).toBe(0);
  expect(effects).toEqual(["close PR", "delete branch", "delete dpl_latest"]);

  tempFailures.set("DELETE /storage/v1/object/website_designs", 1);
  await cleanupDesign(env, fetch, removeBranch);
  expect(effects).toEqual([
    "close PR",
    "delete branch",
    "delete dpl_latest",
    "delete dpl_old",
    "remove website_designs",
    "remove design_images",
  ]);
});

test("does not delete an advanced branch or proceed with cleanup when the deletion lease fails", async () => {
  const { fetch, effects, removeBranch } = fixture({ concurrentPush: true });
  await expect(cleanupDesign(env, fetch, removeBranch)).rejects.toThrow(
    /branch has advanced/i,
  );
  expect(effects).toEqual(["close PR"]);
});
