import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadContext, verifyImage } from "./design-context.mjs";
import { IMPLEMENTATION_REVIEW_PROMPT } from "../server/utils/agent/prompts/review-implementation.ts";

const temporary = process.env.RUNNER_TEMP;
const source = path.join(process.env.GITHUB_WORKSPACE, "source");
const directory = path.join(temporary, "technical-design-job");
const context = await loadContext(directory, process.env.DESIGN_ID);
const image = await verifyImage(directory);
const feedback = context.job?.feedback;
const instructions = feedback
  ? IMPLEMENTATION_REVIEW_PROMPT + "\nCheck that the revision addresses the in-scope feedback and preserves the approved requirements. A requested refinement can differ from the reference image where the approved requirements allow it."
  : IMPLEMENTATION_REVIEW_PROMPT;
const approved = JSON.stringify(feedback
  ? { ...context.designRequest, feedback }
  : context.designRequest);
const head = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
// Keep trusted instructions separate from the PR diff.
const home = path.join(temporary, "review-codex-home");
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(
  path.join(home, "config.toml"),
  [
    `developer_instructions = ${JSON.stringify(instructions)}`,
    'approval_policy = "never"',
    "project_doc_max_bytes = 0",
    'web_search = "disabled"',
    "[features]",
    "computer_use = true",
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
  "Inspect the locally running app at http://127.0.0.1:3010 using Computer Use. Compare it with the attached design image. Reference viewport: " +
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
