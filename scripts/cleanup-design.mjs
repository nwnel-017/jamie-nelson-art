import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
const designIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const commitPattern = /^[0-9a-f]{40}$/;

async function readJson(response, action) {
  if (!response.ok)
    throw new Error(`${action} failed (HTTP ${response.status}).`);
  return response.json();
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
  const required = [
    "DESIGN_ID",
    "GITHUB_REPOSITORY",
    "GH_TOKEN",
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
  ];
  const missing = required.filter((name) => !env[name]?.trim());
  if (missing.length)
    throw new Error(`Missing cleanup settings: ${missing.join(", ")}.`);

  const {
    DESIGN_ID: designId,
    GITHUB_REPOSITORY: repository,
    GH_TOKEN: githubToken,
    SUPABASE_URL: supabaseUrl,
    SUPABASE_SERVICE_ROLE_KEY: serviceKey,
  } = env;
  if (
    !designIdPattern.test(designId) ||
    !/^[\w.-]+\/[\w.-]+$/.test(repository)
  ) {
    throw new Error("Invalid design request ID or GitHub repository.");
  }
  if (
    !URL.canParse(supabaseUrl) ||
    new URL(supabaseUrl).protocol !== "https:"
  ) {
    throw new Error("SUPABASE_URL must be an HTTPS URL.");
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

  console.log("Load discarded design");
  const supabaseHeaders = {
    apikey: serviceKey,
    "Content-Type": "application/json",
  };
  if (!serviceKey.startsWith("sb_secret_")) {
    supabaseHeaders.Authorization = `Bearer ${serviceKey}`;
  }
  const publications = await readJson(
    await send(new URL("/rest/v1/rpc/get_design_publication", supabaseUrl), {
      method: "POST",
      headers: supabaseHeaders,
      body: JSON.stringify({ p_design_id: designId }),
    }),
    "Load discarded design",
  );
  const publication =
    Array.isArray(publications) && publications.length === 1
      ? publications[0]
      : null;
  if (
    !publication?.discarded_at ||
    !Number.isSafeInteger(publication.pr_number) ||
    publication.pr_number < 1 ||
    !commitPattern.test(publication.head ?? "")
  ) {
    throw new Error("A recorded discard and pull request are required.");
  }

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

  console.log("Close design pull request");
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
  let pr = await readJson(await github(path), "Look up design pull request");
  if (!isDesignPullRequest(pr)) {
    throw new Error(
      "The pull request is merged or does not match the discarded design.",
    );
  }
  if (pr.state === "open") {
    pr = await readJson(
      await github(path, "PATCH", { state: "closed" }),
      "Close design pull request",
    );
  }
  if (!isDesignPullRequest(pr) || pr.state !== "closed") {
    throw new Error(
      "GitHub did not confirm the pull request is closed and unmerged.",
    );
  }

  console.log("Remove generated branch");
  const ref = `refs/heads/${branch}`;
  async function verifiedBranchExists() {
    const response = await github(`git/ref/heads/${branch}`);
    if (response.status === 404) return false;
    const current = await readJson(response, "Look up generated branch");
    if (current.ref !== ref || current.object?.sha !== publication.head) {
      throw new Error("The generated branch has advanced since discard.");
    }
    return true;
  }

  if (!(await verifiedBranchExists())) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await removeBranch(repository, ref, publication.head);
      return;
    } catch {
      if (!(await verifiedBranchExists())) return;
      if (attempt === 0) await delay(1000);
    }
  }
  throw new Error("Could not remove the generated branch.");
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
