import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "#types/supabase/database";
import type { GatherSubmission } from "@server/utils/agent/handoff/submission-validation";
import type { AiModel } from "@server/utils/agent/models/ai-model";
import { VerificationAgent } from "@server/utils/agent/requirements/verification-agent";
import { HandoffError } from "@server/utils/agent/http/errors";
import {
  reserveAnalysis,
  finishAnalysis,
  failAnalysis,
  getRequestWithDraft,
  ANALYSIS_LIMIT,
} from "@server/services/agent/requirements/design-drafts.service";

import { submissionHash } from "@server/utils/agent/handoff/submission-hash";
import { initialDraftAnalysis } from "@server/utils/agent/requirements/draft-analysis";
import { ensureDesignRequest } from "@server/services/agent/design-requests.service";

export async function gatherRequirements(
  supabase: SupabaseClient<Database>,
  userId: string,
  submission: GatherSubmission,
  model: AiModel,
) {
  const hash = submissionHash({
    instructions: submission.instructions,
    changeOptions: submission.changeOptions,
    image: Buffer.from(submission.bytes).toString("base64"),
  });
  const id = await ensureDesignRequest(supabase, userId, submission, hash);

  const reservation = await reserveAnalysis(supabase, {
    requestId: id,
    userId,
    submissionId: submission.submissionId,
    baseVersion: 0,
    payloadHash: hash,
    limit: ANALYSIS_LIMIT,
  });

  if (reservation.state === "completed") {
    return getRequestWithDraft(
      supabase,
      id,
      userId,
      ANALYSIS_LIMIT,
      reservation.version,
    );
  }
  try {
    const result = await new VerificationAgent(model).run({
      instructions: submission.instructions,
      changeOptions: submission.changeOptions,
      image: { bytes: submission.bytes, mimeType: "image/png" },
    });
    return await finishAnalysis(supabase, {
      requestId: id,
      userId,
      submissionId: submission.submissionId,
      analysis: initialDraftAnalysis(result),
      answers: [],
      limit: ANALYSIS_LIMIT,
    });
  } catch (error) {
    try {
      await failAnalysis(supabase, {
        requestId: id,
        userId,
        submissionId: submission.submissionId,
      });
    } catch {
      console.error("Failed to record initial analysis failure.");
    }
    throw new HandoffError(
      error instanceof HandoffError ? error.statusCode : 502,
      error instanceof HandoffError
        ? error.message
        : "Could not analyze the design. Please submit again.",
      error instanceof HandoffError ? error.code ?? "ANALYSIS_FAILED" : "ANALYSIS_FAILED",
    );
  }
}
