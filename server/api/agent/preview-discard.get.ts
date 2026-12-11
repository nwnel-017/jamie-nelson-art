import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { inspectDesignDiscard } from "@server/services/agent/implementation/design-discard.service";
import { requireDesignPreview } from "@server/utils/agent/http/design-preview";
import { agentRequestError } from "@server/utils/agent/http/errors";

export default defineEventHandler(async (event) => {
  const { designId, runtime } = await requireDesignPreview(event);
  try {
    const client = serverSupabaseServiceRole<Database>(event);
    const status = await inspectDesignDiscard(client, runtime, designId);
    if (status.state === "stale")
      return { state: status.state, latestUrl: status.latestUrl };
    return { state: status.state };
  } catch (error) {
    throw agentRequestError(error, "Could not look up the design.");
  }
});
