#!/usr/bin/env bash
# Install Claude Code, authorize job spending, and run the approved design prompt.
# Usage: invoke-model.sh <model>
set -euo pipefail

model="$1"
scripts="$(cd "$(dirname "$0")" && pwd)"
job_dir="$RUNNER_TEMP/technical-design-job"
claude_home="$RUNNER_TEMP/claude"
claude="$claude_home/node_modules/.bin/claude"

npm install --prefix "$claude_home" --ignore-scripts --include=optional --no-audit --no-fund @anthropic-ai/claude-code@2.1.334
node "$claude_home/node_modules/@anthropic-ai/claude-code/install.cjs"
"$claude" --version

token="$(node "$scripts/technical-design-job-worker.mjs" authorize)"
echo "::add-mask::$token"

# The model can edit source files but not git history.
git_dir="$GITHUB_WORKSPACE/source/.git"
sudo mount -o bind,ro "$git_dir" "$git_dir"
trap 'cd "$GITHUB_WORKSPACE"; sudo umount "$git_dir"' EXIT
cd "$GITHUB_WORKSPACE/source"

node "$scripts/claude-design-input.mjs" "$job_dir/execution-prompt.txt" "$job_dir/design.png" |
env -i PATH="$PATH" HOME="$claude_home" \
  ANTHROPIC_AUTH_TOKEN="$token" \
  ANTHROPIC_BASE_URL="${TECHNICAL_JOBS_BACKEND_URL%/}/api/agent/technical-jobs/$TECHNICAL_JOB_ID/implementation" \
  ANTHROPIC_DEFAULT_HAIKU_MODEL="$model" ANTHROPIC_DEFAULT_SONNET_MODEL="$model" ANTHROPIC_DEFAULT_OPUS_MODEL="$model" \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1 ENABLE_TOOL_SEARCH=false \
  "$claude" -p --model "$model" \
  --restricted --disable-slash-commands --permission-mode dontAsk --strict-mcp-config \
  --no-session-persistence --system-prompt-file "$job_dir/execution-system-prompt.txt" \
  --tools Read,Glob,Grep,Edit,Write --allowedTools 'Read,Glob,Grep,Edit,Write' \
  --input-format stream-json --output-format stream-json --verbose > "$RUNNER_TEMP/claude-result.jsonl"

jq -se 'map(select(.type == "result")) | last | .subtype == "success" and .is_error == false' \
  "$RUNNER_TEMP/claude-result.jsonl" >/dev/null
