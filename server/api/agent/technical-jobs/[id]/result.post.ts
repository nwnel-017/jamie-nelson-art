import { z } from "zod";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireGitHubWorker } from "@server/utils/auth/requireGitHubWorker";
import { requireDesignRequestId } from "@server/utils/agent/http/request-id";
import { readPlanningConfig } from "@server/utils/agent/github/workflow";
import { readAgentBody } from "@server/utils/agent/http/read-body";
import { agentRequestError, HandoffError } from "@server/utils/agent/http/errors";
import {
  finishTechnicalDesignJob,
  failTechnicalDesignJob,
  recordTechnicalDesignPublication,
} from "@server/services/agent/implementation/technical-design-jobs.service";

const resultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("published"),
    prNumber: z.number().int().positive().safe(),
    head: z.string().regex(/^[0-9a-f]{40}$/),
  }).strict(),
  z
    .object({
      status: z.literal("completed"),
    })
    .strict(),
  z.object({ status: z.literal("failed") }).strict(),
  z.object({
    status: z.literal("feedback_scope"),
    scope: z.enum(["in_scope", "out_of_scope", "unclear", "unavailable"]),
  }).strict(),
]);

export default defineEventHandler(async (event) => {
  try {
    setHeader(event, "cache-control", "no-store");
    const config = readPlanningConfig(useRuntimeConfig(event));
    const worker = await requireGitHubWorker(event, config);
    const jobId = requireDesignRequestId(event);
    const result = resultSchema.safeParse(
      await readAgentBody(event, 256 * 1024, "Implementation result exceeds 256 KB."),
    );
    if (!result.success)
      throw new HandoffError(
        422,
        "Provide a valid design implementation outcome.",
      );
    const supabase = serverSupabaseServiceRole<Database>(event);
    if (result.data.status === "published") {
      await recordTechnicalDesignPublication(supabase, jobId, worker, result.data, config);
    } else if (result.data.status === "feedback_scope") {
      const { data, error } = await supabase.rpc("record_preview_feedback_scope", {
        p_job_id: jobId,
        p_run_id: worker.runId,
        p_run_attempt: worker.runAttempt,
        p_scope: result.data.scope,
      });
      if (error) throw new HandoffError(500, "Could not save the feedback scope decision.");
      if (!data) throw new HandoffError(409, "This workflow cannot decide the feedback scope.");
    } else if (result.data.status === "completed") {
      await finishTechnicalDesignJob(
        supabase,
        jobId,
        worker,
      );
    } else {
      await failTechnicalDesignJob(supabase, jobId, worker);
    }
    return { success: true };
  } catch (error) {
    throw agentRequestError(
      error,
      "Could not save the design implementation result.",
    );
  }
});
