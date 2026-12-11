import { z } from "zod";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import {
  dispatchDesignCleanup,
  readPlanningConnection,
  requirePlanningPullRequest,
} from "@server/utils/agent/github/workflow";
import { requireDesignPreview } from "@server/utils/agent/http/design-preview";
import {
  agentRequestError,
  HandoffError,
} from "@server/utils/agent/http/errors";
import { readAgentBody } from "@server/utils/agent/http/read-body";

const confirmation = z.strictObject({});
const unavailable =
  "This design can only be discarded from its latest unmerged preview. Open the latest preview from your email.";
const needsReview = "Design discarded. The developer will finish cleanup.";

export default defineEventHandler(async (event) => {
  const { designId, artist, runtime } = await requireDesignPreview(event);
  const head = process.env.VERCEL_GIT_COMMIT_SHA;

  try {
    if (!confirmation.safeParse(await readAgentBody(event, 256)).success) {
      throw new HandoffError(422, "Confirm discard from your design preview.");
    }
    if (!head || !/^[0-9a-f]{40}$/.test(head)) {
      throw new HandoffError(409, unavailable);
    }

    const client = serverSupabaseServiceRole<Database>(event);
    const { data: publication, error: lookupError } = await client
      .rpc("get_design_publication", { p_design_id: designId })
      .maybeSingle();
    if (lookupError)
      throw new HandoffError(
        503,
        "Could not look up the design. Please try again.",
      );
    if (!publication || publication.head !== head)
      throw new HandoffError(409, unavailable);
    if (publication.discarded_at)
      throw new HandoffError(409, needsReview, "DISCARD_NEEDS_REVIEW");

    const config = readPlanningConnection(runtime);
    try {
      await requirePlanningPullRequest(config, {
        designId,
        prNumber: publication.pr_number,
        head,
      });
    } catch (error) {
      if (error instanceof HandoffError && error.statusCode === 403) {
        throw new HandoffError(409, unavailable);
      }
      throw error;
    }

    const { data: state, error } = await client.rpc("begin_design_discard", {
      p_design_id: designId,
      p_head: head,
      p_artist_id: artist.sub,
    });
    if (error)
      throw new HandoffError(
        503,
        "Could not discard the design. Please try again.",
      );
    if (state === "busy") {
      throw new HandoffError(
        409,
        "A design revision is in progress. Wait for it to finish before discarding.",
      );
    }
    if (state === "discarded")
      throw new HandoffError(409, needsReview, "DISCARD_NEEDS_REVIEW");
    if (state !== "recorded") throw new HandoffError(409, unavailable);

    try {
      await dispatchDesignCleanup(config, designId);
    } catch {
      console.error("Could not confirm design cleanup dispatch", { designId });
      throw new HandoffError(503, needsReview, "DISCARD_NEEDS_REVIEW");
    }
    return { state: "queued" as const };
  } catch (error) {
    throw agentRequestError(
      error,
      "Could not discard the design. Please try again.",
    );
  }
});
