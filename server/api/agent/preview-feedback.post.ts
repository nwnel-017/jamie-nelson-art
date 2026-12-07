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
  requirePlanningPullRequest,
} from "@server/utils/agent/github/workflow";
import {
  markTechnicalJobDispatched,
  markTechnicalJobDispatchFailed,
} from "@server/services/agent/implementation/technical-design-jobs.service";

const headSchema = z.string().regex(/^[0-9a-f]{40}$/);
const inputSchema = z
  .object({
    head: headSchema,
    feedback: z.string().trim().min(1).max(4000).optional(),
  })
  .strict();
const outcomeSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.enum(["received", "manual_review", "stale", "invalid"]),
  }),
  z.object({
    state: z.literal("available"),
    pr_number: z.number().int().positive(),
  }),
  z.object({ state: z.literal("created"), job_id: z.uuid() }),
]);

export default defineEventHandler(async (event) => {
  setHeader(event, "cache-control", "no-store");
  const runtime = useRuntimeConfig(event);
  const design = process.env.VERCEL_GIT_COMMIT_REF?.match(
    /^agent\/design-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
  );
  const head = process.env.VERCEL_GIT_COMMIT_SHA;
  if (
    !runtime.public.isVercelPreview ||
    !runtime.public.admin ||
    process.env.VERCEL_ENV !== "preview" ||
    !design?.[1] ||
    !head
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
    if (parsed.data.head !== head)
      throw new HandoffError(
        409,
        "This preview has changed. Open the latest preview to send feedback.",
      );

    const client = serverSupabaseServiceRole<Database>(event);
    const status = async (feedback: string | null) => {
      const { data, error } = await client.rpc("submit_preview_feedback", {
        p_design_id: designId,
        p_head: head,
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

    const current = await status(null);
    if (
      parsed.data.feedback === undefined ||
      current.state === "received" ||
      current.state === "manual_review"
    )
      return { state: current.state };
    if (current.state !== "available")
      throw new HandoffError(
        409,
        "This preview is unavailable for feedback. Open the latest verified preview.",
      );

    const config = readPlanningConfig(runtime);
    const requireCurrentPullRequest = async () => {
      try {
        await requirePlanningPullRequest(config, {
          designId,
          prNumber: current.pr_number,
          head,
        });
      } catch (error) {
        if (error instanceof HandoffError && error.statusCode === 403)
          throw new HandoffError(
            409,
            "This preview has changed. Open the latest preview to send feedback.",
          );
        throw new HandoffError(
          503,
          "Could not check the pull request. Please retry.",
        );
      }
    };
    await requireCurrentPullRequest();

    const result = await status(parsed.data.feedback);
    if (result.state === "received" || result.state === "manual_review")
      return { state: result.state };
    if (result.state !== "created")
      throw new HandoffError(
        409,
        "This preview is unavailable for feedback. Open the latest verified preview.",
      );

    // The PR can advance while the revision is reserved.
    try {
      await requireCurrentPullRequest();
    } catch (error) {
      await markTechnicalJobDispatchFailed(client, result.job_id);
      throw error;
    }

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
