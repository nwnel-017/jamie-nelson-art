import { test } from "vitest";
import assert from "node:assert/strict";
import { sendResultEmail } from "../../../scripts/send-design-ready-email.mjs";

const env = {
  TECHNICAL_JOB_ID: "12345678-1234-4234-8234-123456789abc",
  DESIGN_RESULT: "pass",
  PR_NUMBER: "12",
  GITHUB_REPOSITORY: "owner/repo",
  RESEND_API_KEY: "key",
  RESEND_FROM_EMAIL: "Portfolio <updates@example.com>",
  ARTIST_EMAIL: "artist@example.com",
};
function transport(status = 200, result = { id: "email-id" }) {
  const calls = [];
  return {
    calls,
    request: async (url, options) => {
      calls.push({ url: String(url), options });
      return new Response(JSON.stringify(result), { status });
    },
  };
}

test("passing result emails the artist the preview link with a per-job key", async () => {
  const { request, calls } = transport();
  await sendResultEmail(env, request);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  assert.equal(calls[0].options.headers["Idempotency-Key"], `design-result/${env.TECHNICAL_JOB_ID}`);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.subject, "Preview ready for approval");
  assert.deepEqual(body.to, ["artist@example.com"]);
  assert.match(body.text, /https:\/\/github\.com\/owner\/repo\/pull\/12/);
});

test("failing result asks for developer help, with or without a PR", async () => {
  for (const PR_NUMBER of ["12", ""]) {
    const { request, calls } = transport();
    await sendResultEmail({ ...env, DESIGN_RESULT: "fail", PR_NUMBER }, request);
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.subject, "Developer assistance required");
    assert.match(body.text, PR_NUMBER ? /pull\/12/ : new RegExp(env.TECHNICAL_JOB_ID));
  }
});

test("missing configuration or invalid input fails before sending", async () => {
  const invalid = [
    ...["TECHNICAL_JOB_ID", "RESEND_API_KEY", "RESEND_FROM_EMAIL", "ARTIST_EMAIL", "GITHUB_REPOSITORY"]
      .map((key) => ({ [key]: "" })),
    { DESIGN_RESULT: "maybe" },
    { PR_NUMBER: "12\ninjected" },
    { PR_NUMBER: "" },
    { ARTIST_EMAIL: "artist@example.com\nBcc: other@example.com" },
  ];
  for (const changes of invalid) {
    const { request, calls } = transport();
    await assert.rejects(sendResultEmail({ ...env, ...changes }, request));
    assert.equal(calls.length, 0, JSON.stringify(changes));
  }
});

test("Resend errors fail the step without leaking the response body", async () => {
  const { request } = transport(422, { secret: "hidden" });
  await assert.rejects(
    sendResultEmail(env, request),
    (error) => error.message.includes("HTTP 422") && !error.message.includes("hidden"),
  );
});
