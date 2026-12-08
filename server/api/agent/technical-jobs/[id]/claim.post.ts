import { serverSupabaseServiceRole } from "#supabase/server";
import type { Database } from "#types/supabase/database";
import { requireGitHubWorker } from "@server/utils/auth/requireGitHubWorker";
import { requireDesignRequestId } from "@server/utils/agent/http/request-id";
import { readPlanningConnection } from "@server/utils/agent/github/workflow";
import { agentRequestError } from "@server/utils/agent/http/errors";
import { claimTechnicalDesignJob } from "@server/services/agent/implementation/technical-design-jobs.service";

export default defineEventHandler(async (event) => {
  try {
    setHeader(event, "cache-control", "no-store");
    const runtime = useRuntimeConfig(event);
    const config = readPlanningConnection(runtime);
    const worker = await requireGitHubWorker(event, config);
    const jobId = requireDesignRequestId(event);
    const supabase = serverSupabaseServiceRole<Database>(event);
    const storageOrigin = new URL(runtime.public.supabase.url).origin;
    const claim = await claimTechnicalDesignJob(supabase, jobId, worker);
    return claim.claimed ? { ...claim, storageOrigin } : claim;
  } catch (error) {
    throw agentRequestError(
      error,
      "Could not claim the technical planning job.",
    );
  }
});
