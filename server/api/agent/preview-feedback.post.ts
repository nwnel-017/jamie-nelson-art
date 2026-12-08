import { setHeader } from "h3";
import { z } from "zod";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireAdmin } from "@server/utils/auth/requireAdmin";
import { readAgentBody } from "@server/utils/agent/http/read-body";
import {
  agentRequestError,
  HandoffError,
} from "@server/utils/agent/http/errors";
import {
  dispatchPlanningWorkflow,
  readPlanningConfig,
  resolvePlanningCommit,
} from "@server/utils/agent/github/workflow";
import {
  markTechnicalJobDispatched,
  markTechnicalJobDispatchFailed,
} from "@server/services/agent/implementation/technical-design-jobs.service";

const inputSchema = z
  .object({
    feedback: z.string().trim().min(1).max(4000).optional(),
  })
  .strict();
const outcomeSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.enum(["available", "received", "manual_review", "unavailable", "invalid"]),
  }),
  z.object({ state: z.literal("created"), job_id: z.uuid() }),
]);

export default defineEventHandler(async (event) => {
  setHeader(event, "cache-control", "no-store");
  const runtime = useRuntimeConfig(event);
  const design = process.env.VERCEL_GIT_COMMIT_REF?.match(
    /^agent\/design-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
  );
  if (
    !runtime.public.isVercelPreview ||
    !runtime.public.admin ||
    process.env.VERCEL_ENV !== "preview" ||
    !design?.[1]
  )
    throw createError({
      statusCode: 404,
      statusMessage: "Design preview not found.",
    });
  const designId = design[1];
  await requireAdmin(event);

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
    const submit = async (repositorySha: string, feedback: string | null) => {
      const { data, error } = await client.rpc("submit_preview_feedback", {
        p_design_id: designId,
        p_repository_sha: repositorySha,
        p_feedback: feedback,
      });
      const result = outcomeSchema.safeParse(data);
      if (error || !result.success)
        throw new HandoffError(
          503,
          "Could not check preview feedback. Please retry.",
        );
      return result.data;
    };

    const { feedback } = parsed.data;
    if (feedback === undefined) return { state: (await submit("", null)).state };

    const config = readPlanningConfig(runtime);
    const result = await submit(await resolvePlanningCommit(config, designId), feedback);
    if (result.state === "received" || result.state === "manual_review")
      return { state: result.state };
    if (result.state !== "created")
      throw new HandoffError(
        409,
        "This preview is unavailable for feedback. Open the latest verified preview.",
      );

    let runId: string;
    try {
      ({ runId } = await dispatchPlanningWorkflow(
        config,
        result.job_id,
        designId,
      ));
    } catch (error) {
      if (error instanceof HandoffError && error.code === "DISPATCH_FAILED") {
        await markTechnicalJobDispatchFailed(client, result.job_id);
        return { state: "manual_review" };
      }
      // The worker can claim this reservation if GitHub received the dispatch.
      return { state: "received" };
    }
    await markTechnicalJobDispatched(client, result.job_id, runId);
    return { state: "received" };
  } catch (error) {
    throw agentRequestError(error, "Could not send feedback. Please retry.");
  }
});
