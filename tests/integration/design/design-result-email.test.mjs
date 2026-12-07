import { test } from "vitest";
import assert from "node:assert/strict";
import { notifyDesignResult } from "../../../scripts/notify-design-result.mjs";

const job = "12345678-1234-4234-8234-123456789abc";
const sha = "a".repeat(40);
const env = {
  GITHUB_REPOSITORY: "owner/repo",
  GH_TOKEN: "token",
  RESEND_API_KEY: "key",
  RESEND_FROM_EMAIL: "updates@example.test",
  ADMIN_EMAIL: "admin@example.test",
  TECHNICAL_JOBS_BACKEND_URL: "https://backend.example",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "test-identity",
};
const implementation = {
  id: 12,
  run_attempt: 1,
  event: "workflow_dispatch",
  status: "completed",
  path: ".github/workflows/implement-design.yml",
  head_branch: "master",
  display_title: `Technical design job ${job}`,
  conclusion: "failure",
};
const verification = {
  ...implementation,
  id: 13,
  path: ".github/workflows/verify-design-pr.yml",
  display_title: `Verify design PR #17 job ${job}`,
  conclusion: "success",
};
const published = { published_pr_number: 17, published_head_sha: sha };
const passed = {
  context: "design-verification",
  state: "success",
  target_url: "https://github.com/owner/repo/actions/runs/13",
};

function transport(jobState = {}, statuses = [passed]) {
  const emails = [];
  let saved = null;
  let sent = null;

  const request = async (url, options) => {
    const { origin, pathname } = new URL(url);
    if (origin === "https://oidc.example")
      return Response.json({ value: "signed-notification-token" });
    if (origin === "https://backend.example") {
      assert.equal(pathname, `/api/agent/technical-jobs/${job}/email`);
      const body = JSON.parse(options.body);
      if (body.action === "save") saved ??= body.email;
      if (body.action === "sent") sent = "2026-12-04T00:00:00Z";
      return Response.json({
        github_run_id: "12",
        status: "failed",
        result_email: saved,
        email_sent_at: sent,
        ...jobState,
      });
    }
    if (origin === "https://api.resend.com") {
      emails.push(JSON.parse(options.body));
      return Response.json({ id: "sent" });
    }
    assert.equal(origin, "https://api.github.com");
    assert.equal(pathname, `/repos/owner/repo/commits/${sha}/statuses`);
    return Response.json(statuses);
  };

  return { emails, request };
}

test("a verified commit sends the saved PR link without querying a preview", async () => {
  const { emails, request } = transport(published);
  assert.equal(await notifyDesignResult(verification, env, request), "sent");
  assert.match(emails[0].text, /ready for approval/);
  assert.match(emails[0].text, /https:\/\/github.com\/owner\/repo\/pull\/17/);
});

test("the implementation handoff and duplicate claims send no premature outcome", async () => {
  for (const jobState of [
    { ...published, status: "completed" },
    { github_run_id: "99" },
  ]) {
    const { request } = transport(jobState);
    assert.equal(await notifyDesignResult({ ...implementation, conclusion: "success" }, env, request), null);
  }
});

test("a failure before publication includes the request reference", async () => {
  const { emails, request } = transport();
  await notifyDesignResult(implementation, env, request);
  assert.match(emails[0].text, /contact the developer/i);
  assert.match(emails[0].text, new RegExp(job));
});

test("failed or missing verification and failed dispatch include the published PR", async () => {
  for (const run of [verification, { ...verification, conclusion: "cancelled" }, implementation]) {
    const { emails, request } = transport({ ...published, status: "completed" }, [{ ...passed, target_url: "https://github.com/owner/repo/actions/runs/74" }]);
    await notifyDesignResult(run, env, request);
    assert.match(emails[0].text, /contact the developer/i);
    assert.match(emails[0].text, /https:\/\/github.com\/owner\/repo\/pull\/17/);
  }
});

test("an untrusted event or a verifier for a different PR sends nothing", async () => {
  for (const changes of [{ head_branch: "other" }, { run_attempt: 2 }, { path: ".github/workflows/other.yml" }]) {
    assert.equal(await notifyDesignResult({ ...verification, ...changes }, env, () => {
      throw new Error("Unexpected request");
    }), null);
  }
  const { emails, request } = transport(published);
  await notifyDesignResult({ ...verification, display_title: `Verify design PR #18 job ${job}` }, env, request);
  assert.equal(emails.length, 0);
});

test("duplicate completion and a transient mail failure reuse the stored result", async () => {
  const { emails, request } = transport(published);
  let failDelivery = true;
  const deliver = (url, options) => {
    if (failDelivery && String(url).includes("api.resend.com"))
      return new Response("{}", { status: 503 });
    return request(url, options);
  };
  await assert.rejects(notifyDesignResult(verification, env, deliver, async () => {}), /HTTP 503/);
  failDelivery = false;
  const retry = (url, options) => {
    if (String(url).includes("api.github.com")) throw new Error("Do not re-evaluate a saved outcome");
    return deliver(url, options);
  };
  await notifyDesignResult(verification, env, retry);
  await notifyDesignResult(verification, env, retry);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /ready for approval/);
});

test("GitHub read failure leaves the outcome retryable", async () => {
  const { emails, request } = transport(published);
  await assert.rejects(notifyDesignResult(verification, env, (url, options) => {
    if (String(url).includes("api.github.com"))
      return new Response("{}", { status: 503 });
    return request(url, options);
  }), /HTTP 503/);
  assert.equal(emails.length, 0);
});

test("manual scope handoff needs no email, while a verified revision emails the same PR", async () => {
  const handoff = transport({ feedback_scope: "out_of_scope" });
  assert.equal(await notifyDesignResult(implementation, env, handoff.request), null);
  assert.equal(handoff.emails.length, 0);

  const revision = transport({ ...published, feedback_scope: "in_scope", status: "completed" });
  await notifyDesignResult(verification, env, revision.request);
  assert.equal(revision.emails.length, 1);
  assert.match(revision.emails[0].text, /ready for approval/);
  assert.match(revision.emails[0].text, /https:\/\/github.com\/owner\/repo\/pull\/17/);
});
