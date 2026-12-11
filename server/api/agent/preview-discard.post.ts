import { z } from "zod";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { inspectDesignDiscard } from "@server/services/agent/implementation/design-discard.service";
import { dispatchDesignCleanup } from "@server/utils/agent/github/workflow";
import { requireDesignPreview } from "@server/utils/agent/http/design-preview";
import {
  agentRequestError,
  HandoffError,
} from "@server/utils/agent/http/errors";
import { readAgentBody } from "@server/utils/agent/http/read-body";

const confirmation = z.strictObject({});
const unavailable =
  "This design can only be discarded from its latest unmerged preview. Open the latest preview from your email.";
const busy =
  "A design revision is in progress. Wait for it to finish before discarding.";
const needsReview = "Design discarded. The developer will finish cleanup.";

export default defineEventHandler(async (event) => {
  const { designId, artist, runtime } = await requireDesignPreview(event);

  try {
    if (!confirmation.safeParse(await readAgentBody(event, 256)).success) {
      throw new HandoffError(422, "Confirm discard from your design preview.");
    }
    const client = serverSupabaseServiceRole<Database>(event);
    const status = await inspectDesignDiscard(client, runtime, designId);
    if (status.state === "discarded")
      throw new HandoffError(409, needsReview, "DISCARD_NEEDS_REVIEW");
    if (status.state === "busy") throw new HandoffError(409, busy);
    if (status.state !== "available") throw new HandoffError(409, unavailable);

    const { data: state, error } = await client.rpc("begin_design_discard", {
      p_design_id: designId,
      p_head: status.head,
      p_artist_id: artist.sub,
    });
    if (error)
      throw new HandoffError(
        503,
        "Could not discard the design. Please try again.",
      );
    if (state === "busy") throw new HandoffError(409, busy);
    if (state === "discarded")
      throw new HandoffError(409, needsReview, "DISCARD_NEEDS_REVIEW");
    if (state !== "recorded") throw new HandoffError(409, unavailable);

    try {
      await dispatchDesignCleanup(status.config, designId);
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
