import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const designIdPattern = new RegExp(`^${uuid}$`);
const exportPath = new RegExp(
  `^/storage/v1/object/public/website_designs/(${uuid}\\.png)$`,
);
const clarificationName = new RegExp(`^${uuid}\\.(?:png|jpeg|webp)$`);

async function step(name, work) {
  console.log(name);
  try {
    return await work();
  } catch (error) {
    throw new Error(`${name} failed: ${error.message}`, { cause: error });
  }
}

function requireSuccess(response) {
  if (!response.ok)
    throw new Error(`Request failed (HTTP ${response.status}).`);
  return response;
}

const runGit = promisify(execFile);

async function deleteBranch(repository, ref, expectedHead) {
  await runGit(
    "git",
    [
      "push",
      `--force-with-lease=${ref}:${expectedHead}`,
      `https://github.com/${repository}.git`,
      `:${ref}`,
    ],
    { timeout: 15000 },
  );
}

export async function cleanupDesign(
  env = process.env,
  fetchResponse = fetch,
  removeBranch = deleteBranch,
) {
  const {
    DESIGN_ID: designId,
    GITHUB_REPOSITORY: repository,
    GITHUB_REPOSITORY_ID: repositoryId,
    GH_TOKEN: githubToken,
    VERCEL_TOKEN: vercelToken,
    VERCEL_PROJECT_ID: projectId,
    VERCEL_TEAM_ID: teamId,
    SUPABASE_URL: supabaseUrl,
    SUPABASE_SERVICE_ROLE_KEY: serviceKey,
  } = env;
  if (
    !designIdPattern.test(designId ?? "") ||
    !/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") ||
    !/^\d+$/.test(repositoryId ?? "") ||
    !githubToken ||
    !vercelToken ||
    !projectId ||
    !serviceKey ||
    !supabaseUrl ||
    new URL(supabaseUrl).protocol !== "https:"
  ) {
    throw new Error("Missing or invalid cleanup workflow configuration.");
  }
  const branch = `agent/design-${designId}`;

  async function send(url, options) {
    const attempt = () =>
      fetchResponse(url, {
        ...options,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
    const first = await attempt().catch(() => undefined);
    const retryAfter = first?.headers.get("retry-after");
    const rateLimited =
      first?.status === 403 &&
      (retryAfter != null ||
        first.headers.get("x-ratelimit-remaining") === "0" ||
        /secondary rate limit/i.test(
          await first
            .clone()
            .text()
            .catch(() => ""),
        ));
    const transient =
      !first ||
      first.status === 408 ||
      first.status === 429 ||
      first.status >= 500 ||
      rateLimited;
    if (!transient) return first;

    const reset = first?.headers.get("x-ratelimit-reset");
    const wait =
      retryAfter != null
        ? Number(retryAfter) * 1000
        : rateLimited && reset != null
          ? Number(reset) * 1000 - Date.now()
          : rateLimited
            ? 60000
            : 1000;
    await first?.body?.cancel();
    await delay(Math.min(60000, Math.max(1000, wait || 1000)));
    return attempt();
  }

  const client = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: send },
  });
  const publication = await step("Load discarded design", async () => {
    const { data, error } = await client
      .rpc("get_design_publication", { p_design_id: designId })
      .maybeSingle();
    if (
      error ||
      !data?.discarded_at ||
      !Number.isSafeInteger(data.pr_number) ||
      data.pr_number < 1 ||
      !/^[0-9a-f]{40}$/.test(data.head ?? "")
    ) {
      throw new Error("A recorded discard and pull request are required.");
    }
    return data;
  });

  const github = (path, method = "GET", body) =>
    send(`https://api.github.com/repos/${repository}/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2026-03-10",
        "Content-Type": "application/json",
      },
      body: body && JSON.stringify(body),
    });

  await step("Close design pull request", async () => {
    const path = `pulls/${publication.pr_number}`;
    function isDesignPullRequest(pr) {
      return (
        pr?.merged === false &&
        pr.head?.ref === branch &&
        pr.head?.sha === publication.head &&
        pr.head?.repo?.full_name === repository &&
        pr.base?.repo?.full_name === repository
      );
    }
    let pr = await requireSuccess(await github(path)).json();
    if (!isDesignPullRequest(pr))
      throw new Error(
        "The pull request is merged or does not match the discarded design.",
      );
    if (pr.state === "open") {
      pr = await requireSuccess(
        await github(path, "PATCH", { state: "closed" }),
      ).json();
    }
    if (!isDesignPullRequest(pr) || pr.state !== "closed") {
      throw new Error(
        "GitHub did not confirm the pull request is closed and unmerged.",
      );
    }
  });

  await step("Remove generated branch", async () => {
    const ref = `heads/${branch}`;
    const verifiedBranchExists = async () => {
      const current = await github(`git/ref/${ref}`);
      if (current.status === 404) return false;
      const data = await requireSuccess(current).json();
      if (data.ref !== `refs/${ref}` || data.object?.sha !== publication.head) {
        throw new Error("The generated branch has advanced since discard.");
      }
      return true;
    };
    if (!(await verifiedBranchExists())) return;
    try {
      await removeBranch(repository, `refs/${ref}`, publication.head);
    } catch {
      if (!(await verifiedBranchExists())) return;
      await delay(1000);
      try {
        await removeBranch(repository, `refs/${ref}`, publication.head);
      } catch {
        if (await verifiedBranchExists())
          throw new Error("Could not remove the generated branch.");
      }
    }
  });

  await step("Remove preview deployments", async () => {
    const headers = { Authorization: `Bearer ${vercelToken}` };
    const scope = new URLSearchParams(teamId ? { teamId } : {});
    const filters = new URLSearchParams(scope);
    filters.set("projectId", projectId);
    filters.set("branch", branch);
    filters.set("limit", "100");
    const deployments = new Set();
    let cursor = null;
    do {
      if (cursor !== null) filters.set("until", String(cursor));
      const response = await requireSuccess(
        await send(`https://api.vercel.com/v7/deployments?${filters}`, {
          headers,
        }),
      ).json();
      for (const deployment of response.deployments) {
        const source = deployment.gitSource;
        const ref = source?.ref ?? deployment.meta?.githubCommitRef;
        const repo = source?.repoId ?? deployment.meta?.githubRepoId;
        if (
          deployment.projectId !== projectId ||
          ref !== branch ||
          deployment.deleted ||
          (deployment.target != null &&
            !["staging", "preview"].includes(deployment.target)) ||
          deployment.customEnvironment ||
          (source?.type && source.type !== "github") ||
          (repo != null && String(repo) !== repositoryId)
        )
          continue;
        const id = deployment.uid ?? deployment.id;
        if (!/^dpl_[a-zA-Z0-9_]+$/.test(id ?? ""))
          throw new Error("Invalid preview deployment ID.");
        deployments.add(id);
      }
      const next = response.pagination.next;
      if (
        next !== null &&
        (!Number.isSafeInteger(next) || (cursor !== null && next >= cursor))
      ) {
        throw new Error("Invalid preview pagination.");
      }
      cursor = next;
    } while (cursor !== null);

    for (const id of deployments) {
      const removed = await send(
        `https://api.vercel.com/v13/deployments/${id}?${scope}`,
        { method: "DELETE", headers },
      );
      if (removed.status !== 404 && removed.status !== 410)
        requireSuccess(removed);
    }
  });

  await step("Remove uploaded design images", async () => {
    const url = new URL(publication.design_image);
    const name = url.pathname.match(exportPath)?.[1];
    if (url.origin !== new URL(supabaseUrl).origin || !name) {
      throw new Error(
        "The stored design image does not belong to this project's design exports.",
      );
    }
    const { error } = await client.storage
      .from("website_designs")
      .remove([name]);
    if (error) throw new Error("Could not remove the design image.");

    const bucket = client.storage.from("design_images");
    const pageSize = 100;
    for (;;) {
      const { data: files, error: listError } = await bucket.list(designId, {
        limit: pageSize,
      });
      if (
        listError ||
        files.some((file) => !clarificationName.test(file.name))
      ) {
        throw new Error("Could not identify the clarification images.");
      }
      if (!files.length) break;
      const { data: removed, error: removeError } = await bucket.remove(
        files.map((file) => `${designId}/${file.name}`),
      );
      if (removeError || !removed.length)
        throw new Error("Could not remove clarification images.");
    }
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    await cleanupDesign();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
