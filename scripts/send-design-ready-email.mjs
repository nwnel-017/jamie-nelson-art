// Email the artist the result of a design job.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function required(env, key) {
  const value = env[key]?.trim();
  if (!value || /[\r\n]/.test(value)) throw new Error(`Missing or invalid ${key}.`);
  return value;
}

function content(passed, prUrl, jobId) {
  if (passed) {
    if (!prUrl) throw new Error("A passing result needs a pull request.");
    return {
      subject: "Preview ready for approval",
      text: `Your site changes are ready for approval.\n\nPreview: ${prUrl}`,
      html: `<p>Your site changes are ready for approval.</p><p><a href="${prUrl}">Review the preview</a></p>`,
    };
  }
  const message = "Something went wrong while updating your site. A developer needs to help.";
  const link = prUrl ? `Pull request: ${prUrl}` : `Request reference: ${jobId}`;
  return {
    subject: "Developer assistance required",
    text: `${message}\n\n${link}`,
    html: `<p>${message}</p><p>${prUrl ? `<a href="${prUrl}">Pull request</a>` : link}</p>`,
  };
}

export async function sendResultEmail(env = process.env, request = fetch) {
  const jobId = required(env, "TECHNICAL_JOB_ID");
  if (!UUID.test(jobId)) throw new Error("Invalid technical job ID.");
  if (!["pass", "fail"].includes(env.DESIGN_RESULT)) throw new Error("Invalid design result.");
  const prNumber = env.PR_NUMBER?.trim();
  if (prNumber && !/^[1-9][0-9]*$/.test(prNumber)) throw new Error("Invalid pull request number.");
  const repository = required(env, "GITHUB_REPOSITORY");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("Invalid repository.");
  const prUrl = prNumber ? `https://github.com/${repository}/pull/${prNumber}` : undefined;

  const response = await request("https://api.resend.com/emails", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: `Bearer ${required(env, "RESEND_API_KEY")}`,
      "Content-Type": "application/json",
      // One result email per job, even if this step is retried.
      "Idempotency-Key": `design-result/${jobId}`,
    },
    body: JSON.stringify({
      from: required(env, "RESEND_FROM_EMAIL"),
      to: [required(env, "ARTIST_EMAIL")],
      ...content(env.DESIGN_RESULT === "pass", prUrl, jobId),
    }),
  });
  // Never print the response body.
  if (!response.ok) throw new Error(`Resend rejected the email (HTTP ${response.status}).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await sendResultEmail();
}
