#!/usr/bin/env bash
set -euo pipefail

stage="${1:?Missing design stage}"
case "$stage" in
  implementation|verification) ;;
  *) exit 1 ;;
esac

control="$GITHUB_WORKSPACE/control"
source="$GITHUB_WORKSPACE/source"
input="$RUNNER_TEMP/technical-design-job"
runtime="$(mktemp -d "$RUNNER_TEMP/claude-runtime.XXXXXX")"
output="$(mktemp -d "$RUNNER_TEMP/claude-output.XXXXXX")"
cp "$control/scripts/run-design-claude.mjs" "$runtime/runner.mjs"
env -u ANTHROPIC_AUTH_TOKEN npm install --prefix "$runtime" --no-audit --no-fund --ignore-scripts @anthropic-ai/claude-agent-sdk@0.3.332

mounts=(
  --volume "$control:$control:ro"
  --volume "$input:$input:ro"
  --volume "$runtime:/opt/claude:ro"
  --volume "$output:/evidence:rw"
)
network=bridge
if [[ "$stage" == verification ]]; then
  network=host
  mounts+=(
    --volume "$source:$source:ro"
    --volume "$RUNNER_TEMP/review-browser.json:$RUNNER_TEMP/review-browser.json:ro"
    --volume "$RUNNER_TEMP/implementation-review-prompt.txt:$RUNNER_TEMP/implementation-review-prompt.txt:ro"
  )
else
  mounts+=(--volume "$source:$source:rw" --volume "$source/.git:$source/.git:ro")
fi

export ANTHROPIC_BASE_URL="${TECHNICAL_JOBS_BACKEND_URL%/}/api/agent/technical-jobs/$TECHNICAL_JOB_ID/$stage"
status=0
docker run --rm --network "$network" --read-only --cap-drop ALL \
  --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
  --pids-limit 256 --tmpfs /tmp:rw,nosuid,size=512m \
  --env HOME=/tmp --env CLAUDE_CONFIG_DIR=/tmp/claude \
  --env GITHUB_WORKSPACE --env RUNNER_TEMP --env DESIGN_MODEL \
  --env ANTHROPIC_BASE_URL --env ANTHROPIC_AUTH_TOKEN \
  "${mounts[@]}" public.ecr.aws/docker/library/node:24-bookworm-slim \
  node /opt/claude/runner.mjs "$stage" || status=$?

if [[ "$stage" == verification ]]; then
  for artifact in browser-audit.jsonl browser-evidence; do
    if [[ -e "$output/$artifact" ]]; then cp -R "$output/$artifact" "$RUNNER_TEMP/"; fi
  done
  if [[ "$status" == 0 ]]; then
    cp "$output/implementation-review.json" "$RUNNER_TEMP/implementation-review.json"
  fi
fi
exit "$status"
