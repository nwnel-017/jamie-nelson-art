import { z } from "zod";
import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireGitHubWorker } from "@server/utils/auth/requireGitHubWorker";
import { readPlanningConfig } from "@server/utils/agent/planning/github-planning";
import { requireDesignRequestId } from "@server/utils/agent/request-id";
import { readAgentBody } from "@server/utils/agent/read-body";
import { agentRequestError, HandoffError } from "@server/utils/agent/errors";
import {
  getEmailedAt,
  markEmailed,
} from "@server/services/design-result-email.service";

const emailRequest = z.object({ action: z.enum(["read", "sent"]) }).strict();

export default defineEventHandler(async (event) => {
  try {
    setHeader(event, "cache-control", "no-store");
    const config = readPlanningConfig(useRuntimeConfig(event));
    await requireGitHubWorker(event, config, "notification");
    const jobId = requireDesignRequestId(event);
    const body = emailRequest.safeParse(
      await readAgentBody(event, 1000, "Email state request is too large."),
    );
    if (!body.success)
      throw new HandoffError(422, "Provide a valid email state action.");
    const client = serverSupabaseServiceRole<Database>(event);
    if (body.data.action === "sent") return await markEmailed(client, jobId);
    return await getEmailedAt(client, jobId);
  } catch (error) {
    throw agentRequestError(error, "Could not update result email state.");
  }
});
