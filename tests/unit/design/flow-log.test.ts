import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { createFlowLog } from "../../../server/utils/agent/flow-log";
import { HandoffError } from "../../../server/utils/agent/errors";

let lines: Record<string, unknown>[] = [];

beforeEach(() => {
  lines = [];
  const capture = (line: string) => lines.push(JSON.parse(line));
  vi.spyOn(console, "info").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
});

afterEach(() => vi.restoreAllMocks());

test("logs completed stages with duration and a shared trace id", () => {
  const log = createFlowLog("test-flow");
  log.start("authenticate");
  log.end("authenticate");

  assert.deepEqual(lines.map((line) => line.event), ["started", "stage.started", "stage.completed"]);
  assert.equal(lines[2].stage, "authenticate");
  assert.equal(typeof lines[2].durationMs, "number");
  assert.ok(lines.every((line) => line.traceId === log.traceId));
});

test("fail logs the open stage as failed, then the flow", () => {
  const log = createFlowLog("test-flow");
  log.start("done-stage");
  log.end("done-stage");
  log.start("broken-stage");
  log.fail(new HandoffError(400, "Bad input.", "BAD_INPUT"));

  const failures = lines.slice(-2);
  assert.deepEqual(failures.map((line) => line.event), ["stage.failed", "failed"]);
  assert.equal(failures[0].stage, "broken-stage");
  assert.equal(typeof failures[0].durationMs, "number");
  assert.equal(failures[0].code, "BAD_INPUT");
  assert.equal(failures[1].code, "BAD_INPUT");
});

test("never logs raw error messages from unknown errors", () => {
  const log = createFlowLog("test-flow");
  log.start("model");
  log.fail(new TypeError("secret-token-value"));

  assert.ok(!JSON.stringify(lines).includes("secret-token-value"));
  assert.equal(lines.at(-1)?.errorType, "TypeError");
});
