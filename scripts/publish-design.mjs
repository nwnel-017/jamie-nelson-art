import { execFileSync } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { recordPublication, workerContext } from "./technical-design-job-worker.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{40}$/;
const validator = fileURLToPath(new URL("./validate-design-patch.mjs", import.meta.url));

export async function publishDesign(cwd, env = process.env, request = fetch) {
  const { directory, jobId } = workerContext(env);
  const {
    BASE_BRANCH: baseBranch,
    BASE_SHA: baseSha,
    DESIGN_ID: designId,
    PREVIEW_PR_NUMBER: previewPrNumber,
    GITHUB_REPOSITORY: repository,
  } = env;
  if (!UUID.test(designId ?? "") || !SHA.test(baseSha ?? "") ||
      !/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") || !baseBranch) {
    throw new Error("Invalid design publication settings.");
  }

  const run = (command, ...args) => execFileSync(command, args, { cwd, env, encoding: "utf8" }).trim();
  const branch = `agent/design-${designId}`;
  if (run("git", "rev-parse", "HEAD") !== baseSha) throw new Error("Publication checkout does not match the implementation base.");
  if (previewPrNumber) {
    if (!/^[1-9][0-9]*$/.test(previewPrNumber) || !Number.isSafeInteger(Number(previewPrNumber)))
      throw new Error("Invalid preview PR number.");
    const pr = JSON.parse(run("gh", "api", `repos/${repository}/pulls/${previewPrNumber}`));
    if (pr.state !== "open" || pr.head?.sha !== baseSha || pr.head?.ref !== branch ||
        pr.head?.repo?.full_name !== repository)
      throw new Error("The preview no longer matches the open Design PR.");
  }
  run("git", "switch", "--detach");
  run(process.execPath, validator, join(directory, "changes.patch"));
  run("git", "-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com", "commit", "-m", `Implement technical design ${jobId}`);
  const remoteBranch = `refs/heads/${branch}`;
  const lease = previewPrNumber ? [`--force-with-lease=${remoteBranch}:${baseSha}`] : [];
  run("git", "push", ...lease, "origin", `HEAD:${remoteBranch}`);
  const head = run("git", "rev-parse", "HEAD");

  const findPullRequest = () => run("gh", "pr", "list", "--repo", repository,
    "--base", baseBranch, "--head", branch, "--limit", "1", "--json", "number", "--jq", ".[0].number // empty");
  let prNumber = previewPrNumber || findPullRequest();
  if (!previewPrNumber && prNumber) {
    if (!/^[1-9][0-9]*$/.test(prNumber)) throw new Error("Invalid Design PR number.");
    run("gh", "pr", "edit", prNumber, "--repo", repository, "--title", `Update design ${designId}`,
      "--body", `Updated by technical design job ${jobId}. Please review the latest changes.`);
  } else if (!previewPrNumber) {
    run("gh", "pr", "create", "--repo", repository, "--base", baseBranch, "--head", branch,
      "--title", `Design ${designId}`, "--body", `Automated implementation from technical design job ${jobId}. Please review before merging.`);
    prNumber = findPullRequest();
  }
  if (!/^[1-9][0-9]*$/.test(prNumber) || !Number.isSafeInteger(Number(prNumber))) throw new Error("Invalid Design PR number.");

  const publication = { prNumber: Number(prNumber), head };
  await recordPublication(publication, env, request);
  return publication;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { prNumber, head } = await publishDesign(process.cwd());
  await appendFile(process.env.GITHUB_OUTPUT, `pr_number=${prNumber}\nhead_sha=${head}\n`);
}
