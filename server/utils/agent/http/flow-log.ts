import { randomUUID } from "node:crypto";
import { HandoffError } from "./errors";

/** Log only operational metadata; never serialize payloads, tokens or raw errors. */
export function createFlowLog(flow: string) {
  const traceId = randomUUID();
  const started = Date.now();
  const write = (
    event: string,
    metadata: Record<string, unknown> = {},
    level: "info" | "error" = "info",
  ) => {
    console[level](
      JSON.stringify({
        feature: "canva-publisher",
        flow,
        traceId,
        event,
        elapsedMs: Date.now() - started,
        ...metadata,
      }),
    );
  };
  write("started");
  const openStages = new Map<string, number>();
  return {
    traceId,
    write,
    start(stage: string) {
      openStages.set(stage, Date.now());
      write("stage.started", { stage });
    },
    end(stage: string) {
      const start = openStages.get(stage) ?? Date.now();
      openStages.delete(stage);
      write("stage.completed", { stage, durationMs: Date.now() - start });
    },
    /** Logs any open stage as failed, then the flow. */
    fail(error: unknown) {
      for (const [stage, start] of openStages) {
        write("stage.failed", { stage, durationMs: Date.now() - start, ...safeError(error) }, "error");
      }
      openStages.clear();
      write("failed", safeError(error), "error");
    },
  };
}

function safeError(error: unknown) {
  return error instanceof HandoffError
    ? { statusCode: error.statusCode, code: error.code, message: error.message }
    : { errorType: error instanceof Error ? error.name : "UnknownError" };
}
