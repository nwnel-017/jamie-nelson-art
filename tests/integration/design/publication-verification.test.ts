import { describe, test, type TestContext } from "vitest";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { publishDesign } from "../../../scripts/publish-design.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const workflow = (name: string) =>
  parse(readFileSync(join(root, `.github/workflows/${name}.yml`), "utf8"));
const verification = workflow("verify-design-pr");
const implementation = workflow("implement-design");
const design = "12345678-1234-4234-8234-123456789abc";
const jobId = "12345678-1234-4234-8234-123456789abd";
const branch = `agent/design-${design}`;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

type Call = string[];
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "design-publication-"));
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const remote = join(directory, "remote.git");
  const source = join(directory, "source");
  const temporary = join(directory, "temporary");
  const bin = join(directory, "bin");
  const log = join(directory, "github.jsonl");
  git(directory, "init", "--bare", "--quiet", remote);
  git(directory, "clone", "--quiet", remote, source);
  git(source, "config", "user.name", "Fixture");
  git(source, "config", "user.email", "fixture@example.test");
  git(source, "switch", "-c", "master");
  mkdirSync(join(source, "app/pages"), { recursive: true });
  writeFileSync(
    join(source, "app/pages/gallery.vue"),
    "<template>Original</template>\n",
  );
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "Original gallery");
  git(source, "push", "--quiet", "origin", "master");
  symlinkSync(root, join(directory, "control"), "dir");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.GH_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'pr' && args[1] === 'list') console.log(process.env.EXISTING_PR || '');
if (args[0] === 'api' && args[1]?.includes('/pulls/')) console.log(JSON.stringify({state:'open',head:{ref:process.env.HEAD_REF,sha:process.env.PR_SHA,repo:{full_name:process.env.GITHUB_REPOSITORY}},base:{ref:'master'}}));
if (args[0] === 'workflow' && process.env.FAIL_DISPATCH === 'true') process.exit(1);
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(log, "");
  const output = join(directory, "output");
  const run = (script: string, env: Record<string, string> = {}) =>
    spawnSync(
      "bash",
      [
        "-e",
        "-o",
        "pipefail",
        "-c",
        script.replaceAll("${{ github.ref_name }}", "trusted-workflows"),
      ],
      {
        cwd: source,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GH_LOG: log,
          RUNNER_TEMP: temporary,
          DESIGN_ID: design,
          HEAD_REF: branch,
          PR_NUMBER: "17",
          BASE_BRANCH: "master",
          WORKFLOW_REF: "trusted-workflows",
          GITHUB_REPOSITORY: "owner/repo",
          GITHUB_RUN_ID: "123",
          CONTEXT_RUN_ID: "123",
          EXISTING_PR: "17",
          GITHUB_OUTPUT: output,
          ...env,
        },
      },
    );
  const patch = (folder: string, contents: string) => {
    writeFileSync(
      join(source, "app/pages/gallery.vue"),
      `<template>${contents}</template>\n`,
    );
    mkdirSync(join(temporary, folder), { recursive: true });
    writeFileSync(
      join(temporary, folder, "changes.patch"),
      execFileSync("git", ["diff", "--binary"], { cwd: source }),
    );
    git(source, "checkout", "--", ".");
  };
  const calls = (): Call[] =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const recorded: unknown[] = [];
  const publish = async (env: Record<string, string> = {}) => {
    patch("technical-design-job", env.PREVIEW_PR_NUMBER ? "Revised" : "Implemented");
    const previousDispatches = dispatches(calls()).length;
    const published = await publishDesign(source, {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GH_LOG: log,
      RUNNER_TEMP: temporary,
      TECHNICAL_JOB_ID: jobId,
      TECHNICAL_JOBS_BACKEND_URL: "https://portfolio.example",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://identity.example/token",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "token",
      DESIGN_ID: design,
      BASE_SHA: git(source, "rev-parse", "HEAD"),
      BASE_BRANCH: "master",
      WORKFLOW_REF: "trusted-workflows",
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_RUN_ID: "123",
      HEAD_REF: branch,
      EXISTING_PR: "17",
      ...env,
    }, async (url: string | URL, options?: RequestInit) => {
      if (String(url).startsWith("https://identity.example/"))
        return Response.json({ value: "identity" });
      assert.equal(String(url), `https://portfolio.example/api/agent/technical-jobs/${jobId}/result`);
      recorded.push(JSON.parse(String(options?.body)));
      assert.equal(dispatches(calls()).length, previousDispatches);
      return Response.json({ success: true });
    });
    const [, , dispatch] = implementation.jobs.report.steps;
    const dispatched = run(dispatch.run, {
      TECHNICAL_JOB_ID: jobId,
      HEAD_SHA: published.head,
      PR_NUMBER: String(published.prNumber),
      ...env,
    });
    if (dispatched.status !== 0) throw new Error("Verification dispatch failed.");
    return published.head;
  };
  return { directory, remote, source, output, run, patch, calls, publish, recorded };
}

const dispatches = (calls: Call[]) =>
  calls.filter((args) => args[0] === "workflow");
const field = (args: Call, name: string) =>
  args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
const assertDispatch = (args: Call, sha: string) => {
  assert.deepEqual(args.slice(0, 5), [
    "workflow",
    "run",
    "verify-design-pr.yml",
    "--ref",
    "trusted-workflows",
  ]);
  for (const [key, value] of Object.entries({
    pr_number: "17",
    design_id: design,
    context_run_id: "123",
    expected_head_sha: sha,
    job_id: jobId,
  }))
    assert.equal(field(args, key), value, key);
};

describe("design publication and verification handoff", () => {
  test("verification dispatch follows authoritative implementation reporting", () => {
    const steps = implementation.jobs.report.steps;
    const report = steps.findIndex((step: { run?: string }) => step.run?.endsWith(" result"));
    const dispatch = steps.findIndex((step: { run?: string }) => step.run?.includes("gh workflow run"));
    assert.ok(report > -1 && report < dispatch);
    assert.match(steps[dispatch].if, /needs.publish.result == 'success'/);
  });

  test("verification binds the expected commit to the dispatch input", () => {
    const validation = verification.jobs.pr.steps.find(
      (step: { id: string }) => step.id === "pr",
    );
    assert.equal(
      validation.env.EXPECTED_SHA,
      "${{ inputs.expected_head_sha }}",
    );
  });

  test("publishes the implementation and records failed verification without another dispatch", async (t) => {
    const { remote, source, output, run, calls, publish, recorded } = fixture(t);
    const originalMaster = git(remote, "rev-parse", "refs/heads/master");
    const initial = await publish();
    assert.deepEqual(recorded, [{ status: "published", prNumber: 17, head: initial }]);
    assert.equal(git(remote, "rev-parse", `${initial}^`), originalMaster);
    assertDispatch(dispatches(calls())[0]!, initial);
    const validate = verification.jobs.pr.steps.find(
      (step: { id: string }) => step.id === "pr",
    ).run;
    assert.equal(
      run(validate, { EXPECTED_SHA: initial, PR_SHA: initial }).status,
      0,
    );
    assert.match(
      readFileSync(output, "utf8"),
      new RegExp(`head_sha=${initial}`),
    );
    const status = verification.jobs["verification-status"].steps.find(
      (step: { id: string }) => step.id === "status",
    ).run;
    assert.equal(
      run(status, {
        HEAD_SHA: initial,
        READY_RESULT: "failure",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_STEP_SUMMARY: output,
      }).status,
      1,
    );
    assert.ok(
      calls().some(
        (args) =>
          args.includes(`repos/owner/repo/statuses/${initial}`) &&
          args.includes("state=failure"),
      ),
    );
    assert.equal(git(remote, "rev-parse", `refs/heads/${branch}`), initial);
    assert.equal(dispatches(calls()).length, 1);
    assert.equal(
      git(remote, "rev-parse", "refs/heads/master"),
      originalMaster,
      "Implementation and verification must leave master untouched",
    );
    assert.equal(
      calls().some((args) => args[0] === "pr" && args[1] === "merge"),
      false,
    );
    assert.equal(git(source, "status", "--porcelain"), "");
  });

  test("keeps the recorded PR and commit when verification cannot be dispatched", async (t) => {
    const { publish, remote, recorded } = fixture(t);
    await assert.rejects(publish({ FAIL_DISPATCH: "true" }));
    const head = git(remote, "rev-parse", `refs/heads/${branch}`);
    assert.deepEqual(recorded, [{ status: "published", prNumber: 17, head }]);
  });

  test("publishes a revision only on the existing PR at the reviewed head", async (t) => {
    const { source, calls, publish, recorded } = fixture(t);
    const initial = await publish();
    // Start a separate implementation run on the same PR.
    git(source, "switch", "--detach", initial);
    const firstCalls = calls().length;
    const revised = await publish({ PREVIEW_PR_NUMBER: "17", PR_SHA: initial });
    assert.equal(git(source, "rev-parse", `${revised}^`), initial);
    assert.deepEqual(recorded.at(-1), { status: "published", prNumber: 17, head: revised });
    const revisionCalls = calls().slice(firstCalls);
    assert.ok(revisionCalls.some(args => args[0] === "api" && args[1] === "repos/owner/repo/pulls/17"));
    assert.ok(!revisionCalls.some(args => args[0] === "pr"));
  });

  test("preserves developer changes when the existing Design branch advances", async (t) => {
    const { directory, remote, source, calls, publish, recorded } = fixture(t);
    const base = git(source, "rev-parse", "HEAD");
    const human = join(directory, "human");
    git(directory, "clone", "--quiet", "--branch", "master", remote, human);
    git(human, "config", "user.name", "Developer");
    git(human, "config", "user.email", "developer@example.test");
    writeFileSync(join(human, "app/pages/gallery.vue"), "<template>Developer update</template>\n");
    git(human, "commit", "--quiet", "-am", "Change the gallery");
    git(human, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
    const advanced = git(human, "rev-parse", "HEAD");

    await assert.rejects(publish({ BASE_SHA: base }), /failed to push/);
    assert.equal(git(remote, "rev-parse", `refs/heads/${branch}`), advanced);
    assert.deepEqual(calls(), []);
    assert.deepEqual(recorded, []);
  });

  test(
    "rejects verification dispatched for an earlier PR commit",
    async (t) => {
      const { run, publish } = fixture(t);
      const head = await publish();
      const validate = verification.jobs.pr.steps.find(
        (step: { id: string }) => step.id === "pr",
      ).run;
      assert.notEqual(
        run(validate, { EXPECTED_SHA: "a".repeat(40), PR_SHA: head }).status,
        0,
      );
    },
  );
});
