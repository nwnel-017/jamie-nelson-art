import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export async function runBudgetCli(endpoint, token, compact = false) {
  assert.match(spawnSync("codex", ["--version"], { encoding: "utf8" }).stdout, /0\.169\.0/);
  const home = await mkdtemp(join(tmpdir(), "budget-cli-44-"));
  const info = join(home, "proxy.json");
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, CODEX_HOME: home };
  const proxy = spawn(process.env.BUDGET_CLI_PROXY, ["--server-info", info, "--upstream-url", endpoint], { env });
  let errors = "";
  proxy.stderr.on("data", chunk => { errors += chunk; });
  proxy.stdin.end(`${token}\n`);
  let child;
  try {
    let port;
    for (let n = 0; n < 100; n++) {
      try { port = JSON.parse(await readFile(info, "utf8")).port; break; } catch { await delay(20); }
    }
    assert.ok(port, `Proxy did not start: ${errors}`);
    const url = `http://127.0.0.1:${port}`;
    await mkdir(join(home, "work"));
    await writeFile(join(home, "config.toml"), `
model_provider = "codex-action-responses-proxy"
model = "gpt-5.4"
approval_policy = "never"
project_doc_max_bytes = 0
web_search = "disabled"
model_auto_compact_token_limit = ${compact ? 1 : 1000000}
[features]
multi_agent = false
multi_agent_v2 = false
shell_tool = false
unified_exec = false
[agents]
enabled = false
[model_providers.codex-action-responses-proxy]
name = "Codex Action Responses Proxy"
base_url = "${url}/v1"
wire_api = "responses"
request_max_retries = 1
stream_max_retries = 1
stream_idle_timeout_ms = 2000
`);
    child = spawn("codex", ["exec", "--ephemeral", "--ignore-rules", "--skip-git-repo-check", "--sandbox", "read-only", "--json", "--cd", join(home, "work"), "Follow the fake response."], {
      env: { ...env, HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url, NO_PROXY: "127.0.0.1,localhost" },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    const code = await new Promise(resolve => child.once("exit", resolve));
    clearTimeout(timer);
    assert.notEqual(code, null, `CLI timeout: ${stderr}`);
    return { code, stdout, stderr };
  } finally {
    child?.kill(); proxy.kill();
    await rm(home, { recursive: true, force: true });
  }
}
