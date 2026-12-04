import { test } from "vitest";
import assert from "node:assert/strict";
import {
  readFileSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
test("preparation separates trusted instructions from review data", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "verification-prepare-"));
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, "source");
  const temporary = join(directory, "temporary");
  mkdirSync(source);
  mkdirSync(temporary);
  const git = (...args) => {
    const result = spawnSync("git", ["-C", source, ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(source, "page.txt"), "Original\n");
  git("add", ".");
  git("commit", "-m", "Base");
  git("update-ref", "refs/remotes/origin/master", "HEAD");
  writeFileSync(join(source, "page.txt"), "Updated\n");
  git("commit", "-am", "Design");
  const approvedDirectory = join(temporary, "technical-design-job");
  mkdirSync(approvedDirectory);
  const image = readFileSync("public/apple-touch-icon.png");
  writeFileSync(join(approvedDirectory, "design.png"), image);
  writeFileSync(
    join(approvedDirectory, "image.json"),
    JSON.stringify({
      sha256: createHash("sha256").update(image).digest("hex"),
      width: 180,
      height: 180,
    }),
  );
  writeFileSync(
    join(approvedDirectory, "input.json"),
    JSON.stringify({
      designRequest: {
        id: "12345678-1234-4234-8234-123456789abc",
        draft_version: 1,
        instructions: "Gallery",
        requirements: ["Make gallery blue"],
        answers: [],
        change_options: [],
        design_image:
          "https://example.supabase.co/storage/v1/object/public/website_designs/design.png",
      },
    }),
  );
  const run = () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/prepare-design-review.mjs"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_WORKSPACE: directory,
          RUNNER_TEMP: temporary,
          BASE_REF: "master",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(
      join(temporary, "review-codex-home/config.toml"),
      "utf8",
    );
  };
  const review = run();
  assert.match(review, /developer_instructions = "You are reviewing/);
  assert.equal(review.includes("Updated"), false);
  assert.match(review, /mcp_servers.playwright/);
  assert.match(review, /web_search = "disabled"/);
  assert.match(review, /multi_agent = false/);
  assert.match(review, /enabled = false/);
  assert.match(review, /DESIGN_BROWSER_CDP/);
  assert.match(review, /DESIGN_BROWSER_ASSETS = .*review-assets.json/);
  assert.equal(review.includes("--allowed-origins"), false);
  assert.equal(review.includes("--executable-path"), false);
  const diff = readFileSync(
    join(temporary, "implementation-review-prompt.txt"),
    "utf8",
  );
  assert.match(diff, /untrusted data/);
  assert.match(diff, /\+Updated/);
  assert.equal(diff.includes("You are reviewing"), false);

  unlinkSync(join(approvedDirectory, "design.png"));
  const result = spawnSync(
    process.execPath,
    ["scripts/prepare-design-review.mjs"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_WORKSPACE: directory,
        RUNNER_TEMP: temporary,
        BASE_REF: "master",
      },
    },
  );
  assert.notEqual(result.status, 0);
});
