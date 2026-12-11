import { z } from "zod";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireDesignPreview } from "@server/utils/agent/http/design-preview";
import { readAgentBody } from "@server/utils/agent/http/read-body";
import {
  agentRequestError,
  HandoffError,
} from "@server/utils/agent/http/errors";
import {
  readPlanningConfig,
  resolvePlanningCommit,
} from "@server/utils/agent/github/workflow";
import { dispatchTechnicalJob } from "@server/services/agent/implementation/technical-design-jobs.service";

const inputSchema = z
  .object({
    feedback: z.string().trim().min(1).max(4000),
  })
  .strict();
const outcomeSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.enum(["received", "manual_review", "unavailable", "discarded"]),
  }),
  z.object({ state: z.literal("created"), job_id: z.uuid() }),
]);

export default defineEventHandler(async (event) => {
  const { designId, runtime } = await requireDesignPreview(event);

  try {
    const parsed = inputSchema.safeParse(
      await readAgentBody(event, 32768, "Feedback is too long."),
    );
    if (!parsed.success)
      throw new HandoffError(
        422,
        "Enter feedback between 1 and 4000 characters.",
      );

    const client = serverSupabaseServiceRole<Database>(event);
    const config = readPlanningConfig(runtime);
    const { data, error } = await client.rpc("submit_preview_feedback", {
      p_design_id: designId,
      p_repository_sha: await resolvePlanningCommit(config, designId),
      p_feedback: parsed.data.feedback,
    });
    const outcome = outcomeSchema.safeParse(data);
    if (error || !outcome.success)
      throw new HandoffError(503, "Could not send feedback. Please retry.");
    const result = outcome.data;
    if (result.state === "received" || result.state === "manual_review")
      return { state: result.state };
    if (result.state === "discarded")
      throw new HandoffError(409, "This design was discarded.");
    if (result.state !== "created")
      throw new HandoffError(
        409,
        "This preview is unavailable for feedback. Open the latest verified preview.",
      );

    try {
      await dispatchTechnicalJob(client, config, result.job_id, designId);
    } catch (error) {
      // A failed dispatch needs a developer; otherwise the worker can still claim the job.
      const failed = error instanceof HandoffError && error.code === "DISPATCH_FAILED";
      return { state: failed ? "manual_review" : "received" };
    }
    return { state: "received" };
  } catch (error) {
    throw agentRequestError(error, "Could not send feedback. Please retry.");
  }
});
