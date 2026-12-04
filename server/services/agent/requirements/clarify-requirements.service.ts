import { getClarificationImage } from "./design-images.service";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "#types/supabase/database";
import type { AiModel } from "@server/utils/agent/models/ai-model";
import {
  latestImageAnswers,
  type DesignRequest,
} from "@server/utils/agent/design-request";
import { ClarificationAgent } from "@server/utils/agent/requirements/clarification-agent";
import { HandoffError } from "@server/utils/agent/http/errors";
import {
  parseClarificationSubmission,
  validateClarificationAnswers,
} from "@server/utils/agent/handoff/submission-validation";
import { submissionHash } from "@server/utils/agent/handoff/submission-hash";
import { getDesignRequest } from "@server/services/agent/design-requests.service";
import {
  getDesignDraft,
  getRequestWithDraft,
  reserveAnalysis,
  finishAnalysis,
  failAnalysis,
  ANALYSIS_LIMIT,
} from "@server/services/agent/requirements/design-drafts.service";

export async function clarifyDesignRequest(
  supabase: SupabaseClient<Database>,
  id: string,
  userId: string,
  body: unknown,
  model: AiModel,
): Promise<DesignRequest> {
  const input = parseClarificationSubmission(body);
  const request = await getDesignRequest(supabase, id, userId);
  const draft = await getDesignDraft(supabase, id, input.draft_version);
  if (!draft)
    throw new HandoffError(
      409,
      "This draft is unavailable. Refresh the analysis.",
      "STALE_DRAFT",
    );
  const answers = validateClarificationAnswers(input.answers, draft);
  for (const answer of answers) {
    if (!answer.image_id) continue;
    const image = await getClarificationImage(supabase, id, answer.image_id);
    if (image.question_id !== answer.question_id)
      throw new HandoffError(
        422,
        "This image belongs to a different question.",
        "INVALID_ANSWERS",
      );
    answer.image = image;
  }
  const hash = submissionHash({ draft_version: input.draft_version, answers });
  const reservation = await reserveAnalysis(supabase, {
    requestId: id,
    userId,
    submissionId: input.submission_id,
    baseVersion: input.draft_version,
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
    const result = await new ClarificationAgent(model).run({
      instructions: request.instructions,
      changeOptions: request.change_options ?? [],
      draft,
      answers,
      images: latestImageAnswers([...draft.answers, ...answers]).map(
        (a) => a.image,
      ),
    });
    return await finishAnalysis(supabase, {
      requestId: id,
      userId,
      submissionId: input.submission_id,
      analysis: result,
      answers,
      limit: ANALYSIS_LIMIT,
      source: draft,
    });
  } catch (error) {
    try {
      await failAnalysis(supabase, {
        requestId: id,
        userId,
        submissionId: input.submission_id,
      });
    } catch {
      console.error("Failed to record a clarification analysis failure.");
    }
    throw new HandoffError(
      error instanceof HandoffError ? error.statusCode : 502,
      error instanceof HandoffError
        ? error.message
        : "Could not refine the design plan. Your latest draft has been kept.",
      error instanceof HandoffError ? error.code ?? "ANALYSIS_FAILED" : "ANALYSIS_FAILED",
    );
  }
}
