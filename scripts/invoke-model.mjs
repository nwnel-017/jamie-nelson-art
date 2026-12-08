// Install Claude Code, authorize job spending, and run the approved design prompt.
// Usage: node invoke-model.mjs <model>

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { authorizeBudget } from "./technical-design-job-worker.mjs";

const model = process.argv[2];
if (!model) throw new Error("Expected a model.");
const env = process.env;
const jobDir = join(env.RUNNER_TEMP, "technical-design-job");
const claudeHome = join(env.RUNNER_TEMP, "claude");
const claude = join(claudeHome, "node_modules/.bin/claude");
const source = join(env.GITHUB_WORKSPACE, "source");
const gitDir = join(source, ".git");
const run = (command, args) => execFileSync(command, args, { stdio: "inherit" });

run("npm", ["install", "--prefix", claudeHome, "--ignore-scripts", "--include=optional", "--no-audit", "--no-fund", "@anthropic-ai/claude-code@2.1.334"]);
run("node", [join(claudeHome, "node_modules/@anthropic-ai/claude-code/install.cjs")]);
run(claude, ["--version"]);

const token = await authorizeBudget(env);
console.log(`::add-mask::${token}`);

const input = JSON.stringify({
  type: "user",
  parent_tool_use_id: null,
  message: {
    role: "user",
    content: [
      { type: "text", text: readFileSync(join(jobDir, "execution-prompt.txt"), "utf8") },
      { type: "image", source: { type: "base64", media_type: "image/png", data: readFileSync(join(jobDir, "design.png"), "base64") } },
    ],
  },
}) + "\n";

// The model can edit source files but not git history.
run("sudo", ["mount", "-o", "bind,ro", gitDir, gitDir]);
let result;
try {
  result = spawnSync(claude, [
    "-p", "--model", model,
    "--restricted", "--disable-slash-commands", "--permission-mode", "dontAsk", "--strict-mcp-config",
    "--no-session-persistence", "--system-prompt-file", join(jobDir, "execution-system-prompt.txt"),
    "--tools", "Read,Glob,Grep,Edit,Write", "--allowedTools", "Read,Glob,Grep,Edit,Write",
    "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
  ], {
    cwd: source,
    input,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "pipe", "inherit"],
    // Only pass what Claude Code needs; no runner credentials.
    env: {
      PATH: env.PATH,
      HOME: claudeHome,
      ANTHROPIC_AUTH_TOKEN: token,
      ANTHROPIC_BASE_URL: `${env.TECHNICAL_JOBS_BACKEND_URL.replace(/\/$/, "")}/api/agent/technical-jobs/${env.TECHNICAL_JOB_ID}/implementation`,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
      // The gateway only accepts streaming; a non-streaming retry would stop the budget.
      CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
      // The gateway replies only after a turn ends (up to 15 min); wait longer than that.
      API_TIMEOUT_MS: String(16 * 60_000),
      ENABLE_TOOL_SEARCH: "false",
    },
  });
} finally {
  run("sudo", ["umount", gitDir]);
}

const final = (result.stdout ?? "").split("\n").filter(Boolean)
  .map((line) => JSON.parse(line)).filter((event) => event.type === "result").at(-1);
if (result.status !== 0 || final?.subtype !== "success" || final.is_error !== false) {
  console.error("Claude Code did not finish successfully.");
  process.exit(1);
}
