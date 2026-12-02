import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "#types/supabase/database";
import { HandoffError } from "@server/utils/agent/errors";

type Client = SupabaseClient<Database>;

export async function getEmailedAt(client: Client, jobId: string) {
  const { data, error } = await client
    .from("technical_design_jobs")
    .select("emailed_at")
    .eq("id", jobId)
    .maybeSingle();
  if (error) throw new HandoffError(500, "Could not read email delivery.");
  if (!data) throw new HandoffError(404, "Technical job not found.");
  return data;
}

export async function markEmailed(client: Client, jobId: string) {
  // Keep the first delivery time when retries record it again.
  const { error } = await client
    .from("technical_design_jobs")
    .update({ emailed_at: new Date().toISOString() })
    .eq("id", jobId)
    .is("emailed_at", null);
  if (error) throw new HandoffError(500, "Could not record email delivery.");
  return getEmailedAt(client, jobId);
}
