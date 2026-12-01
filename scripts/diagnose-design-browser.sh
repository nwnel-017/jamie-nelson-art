#!/usr/bin/env bash
# Capture startup evidence before the Action removes Docker access.
set -u
output="${RUNNER_TEMP:?}/browser-startup"
mkdir -p "$output"
for container in design-review-app design-review-browser design-review-proxy; do
  docker inspect "$container" > "$output/$container.inspect.json" 2>&1
  docker logs --timestamps --tail 200 "$container" > "$output/$container.log" 2>&1
done
docker network inspect design-review > "$output/network.json" 2>&1
for port in 3010 9222; do
  path=/
  if [[ "$port" = 9222 ]]; then path=/json/version; fi
  curl --verbose --fail --connect-timeout 2 --max-time 5 "http://127.0.0.1:$port$path" > "$output/host-$port.txt" 2>&1
  echo "curl_exit=$?" >> "$output/host-$port.txt"
done
# Distinguish app, Chromium loopback, fixed debugger forwarder, and proxy DNS failures.
docker exec design-review-app node --input-type=module -e '
for (const port of [3010, 9222, 9223]) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${port === 3010 ? "/" : "/json/version"}`, { signal: AbortSignal.timeout(3000) });
    console.log(port, response.status, await response.text());
  } catch (error) { console.log(port, String(error), String(error.cause)); }
}' > "$output/app-hops.txt" 2>&1
docker exec design-review-proxy node --input-type=module -e '
import { lookup } from "node:dns/promises";
try { console.log(await lookup("design-review-app", { all: true })); } catch (error) { console.log(String(error)); }
for (const port of [3010, 9223]) {
  try {
    const response = await fetch(`http://design-review-app:${port}${port === 3010 ? "/" : "/json/version"}`, { headers: { Host: "127.0.0.1" }, signal: AbortSignal.timeout(3000) });
    console.log(port, response.status, await response.text());
  } catch (error) { console.log(port, String(error), String(error.cause)); }
}' > "$output/proxy-hops.txt" 2>&1
cat "$output"/*.log "$output"/host-*.txt "$output"/*-hops.txt
# Diagnostics never replace the startup command's exit status.
exit 0
