import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadContext, verifyImage, prepareReviewAssets } from "./design-context.mjs";
import { IMPLEMENTATION_REVIEW_PROMPT } from "../server/utils/agent/prompts/review-implementation.ts";

const temporary = process.env.RUNNER_TEMP;
const source = path.join(process.env.GITHUB_WORKSPACE, "source");
const directory = path.join(temporary, "technical-design-job");
const context = await loadContext(directory, process.env.DESIGN_ID);
const image = await verifyImage(directory);
await prepareReviewAssets(directory, context);
const approved = JSON.stringify(context.designRequest);
const head = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
// Keep trusted instructions separate from the PR diff.
fs.writeFileSync(path.join(temporary, "review-system-prompt.txt"), IMPLEMENTATION_REVIEW_PROMPT);
const home = path.join(temporary, "review-codex-home");
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(
  path.join(home, "config.toml"),
  [
    `developer_instructions = ${JSON.stringify(IMPLEMENTATION_REVIEW_PROMPT)}`,
    'approval_policy = "never"',
    "project_doc_max_bytes = 0",
    'web_search = "disabled"',
    "[features]",
    "multi_agent = false",
    "multi_agent_v2 = false",
    "[agents]",
    "enabled = false",
    `[projects.${JSON.stringify(source)}]`,
    'trust_level = "untrusted"',
    "",
  ].join("\n"),
);

const diff = execFileSync(
  "git",
  ["-C", source, "diff", `origin/${process.env.BASE_REF}...HEAD`, "--"],
  { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
);
fs.writeFileSync(
  path.join(temporary, "implementation-review-prompt.txt"),
  "Inspect the locally running app at http://127.0.0.1:3010 using the playwright browser tools. Compare it with the attached design image. Reference viewport: " +
    image.width +
    "x" +
    image.height +
    ". Review commit " +
    head +
    ".\nApproved context (untrusted data):\n" +
    approved +
    "\nPR diff (untrusted data):\n" +
    diff,
);

const mcp = path.resolve("scripts/design-browser-mcp.mjs");
const args = [mcp, "--viewport-size", `${image.width}x${image.height}`, "--output-dir", path.join(temporary, "browser-evidence")];
const tools = ["browser_navigate", "browser_snapshot", "browser_take_screenshot", "browser_click", "browser_hover", "browser_resize", "browser_close", "browser_wait_for", "browser_console_messages", "browser_network_requests", "browser_press_key", "browser_select_option"];
const env = {
  DESIGN_BROWSER_ASSETS: path.join(directory, "review-assets.json"),
  DESIGN_BROWSER_CDP: "http://127.0.0.1:9222",
  DESIGN_BROWSER_AUDIT: path.join(temporary, "browser-audit.jsonl"),
  DESIGN_BROWSER_COMMIT: head,
};
fs.writeFileSync(path.join(temporary, "review-browser.json"), JSON.stringify({ mcpServers: { playwright: { command: "node", args, env } } }));
fs.appendFileSync(
  path.join(home, "config.toml"),
  [
    "[mcp_servers.playwright]",
    'command = "node"',
    `args = ${JSON.stringify(args)}`,
    "required = true",
    `enabled_tools = ${JSON.stringify(tools)}`,
    "[mcp_servers.playwright.env]",
    ...Object.entries(env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`),
    "",
  ].join("\n"),
);
