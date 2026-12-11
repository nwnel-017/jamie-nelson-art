import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "#types/supabase/database";
import {
  readPlanningConnection,
  requirePlanningPullRequest,
} from "@server/utils/agent/github/workflow";
import { HandoffError } from "@server/utils/agent/http/errors";

export async function inspectDesignDiscard(
  client: SupabaseClient<Database>,
  runtime: Parameters<typeof readPlanningConnection>[0],
  designId: string,
) {
  const head = process.env.VERCEL_GIT_COMMIT_SHA;
  if (!head || !/^[0-9a-f]{40}$/.test(head))
    return { state: "unavailable" } as const;

  const { data: publication, error } = await client
    .rpc("get_design_publication", { p_design_id: designId })
    .maybeSingle();
  if (error)
    throw new HandoffError(
      503,
      "Could not look up the design. Please try again.",
    );
  if (!publication) return { state: "unavailable" } as const;
  if (publication.discarded_at) return { state: "discarded" } as const;
  if (publication.revision_active) return { state: "busy" } as const;
  if (publication.head !== head) {
    const branchHost = process.env.VERCEL_BRANCH_URL;
    const latestUrl =
      branchHost && /^[a-z0-9-]+\.vercel\.app$/.test(branchHost)
        ? `https://${branchHost}`
        : undefined;
    return { state: "stale", latestUrl } as const;
  }

  const config = readPlanningConnection(runtime);
  try {
    await requirePlanningPullRequest(config, {
      designId,
      prNumber: publication.pr_number,
      head,
    });
  } catch (error) {
    if (error instanceof HandoffError && error.statusCode === 403) {
      return { state: "unavailable" } as const;
    }
    throw error;
  }
  return { state: "available", head, config } as const;
}
