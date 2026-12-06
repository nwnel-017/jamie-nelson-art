import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";

const verification = process.argv[2] === "verification";
const temporary = process.env.RUNNER_TEMP;
const input = join(temporary, "technical-design-job");
const control = join(process.env.GITHUB_WORKSPACE, "control");
const source = join(process.env.GITHUB_WORKSPACE, "source");
const prompts = join(control, "server/utils/agent/prompts");
const systemPrompt = verification
  ? (await import(pathToFileURL(join(prompts, "review-implementation.ts")))).IMPLEMENTATION_REVIEW_PROMPT
  : (await import(pathToFileURL(join(prompts, "execute-technical-instructions.ts")))).TECHNICAL_EXECUTION_PROMPT;
const prompt = await readFile(verification
  ? join(temporary, "implementation-review-prompt.txt")
  : join(input, "execution-prompt.txt"), "utf8");
const image = await readFile(join(input, "design.png"), "base64");

async function* userMessage() {
  yield {
    type: "user",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        { type: "text", text: prompt },
        { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
      ],
    },
  };
}

const tools = verification ? ["Read", "Glob", "Grep"] : ["Read", "Glob", "Grep", "Edit", "Write"];
const model = process.env.DESIGN_MODEL;
const options = {
  cwd: source,
  systemPrompt,
  model,
  tools,
  allowedTools: [...tools],
  permissionMode: "dontAsk",
  persistSession: false,
  settingSources: [],
  strictMcpConfig: true,
  env: {
    ...process.env,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
    ENABLE_TOOL_SEARCH: "false",
  },
};

if (verification) {
  const { args, env, tools: browserTools } = JSON.parse(await readFile(join(temporary, "review-browser.json"), "utf8"));
  args[args.indexOf("--output-dir") + 1] = "/evidence/browser-evidence";
  options.mcpServers = {
    playwright: {
      command: "node",
      args,
      env: { ...env, DESIGN_BROWSER_AUDIT: "/evidence/browser-audit.jsonl" },
    },
  };
  options.allowedTools.push(...browserTools.map((tool) => `mcp__playwright__${tool}`));
  const schema = JSON.parse(await readFile(join(control, ".github/codex/implementation-review.schema.json"), "utf8"));
  options.outputFormat = { type: "json_schema", schema };
}

let result;
for await (const message of query({ prompt: userMessage(), options })) {
  if (message.type === "result") result = message;
}
if (result?.subtype !== "success" || result.is_error) throw new Error("Claude Code did not complete the design stage.");
if (verification) {
  if (!result.structured_output) throw new Error("Claude Code did not return a review.");
  await writeFile("/evidence/implementation-review.json", JSON.stringify(result.structured_output));
}
