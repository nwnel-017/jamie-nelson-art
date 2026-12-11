// TO DO --> review existing tests and make sure they pass
import { afterEach, test, vi } from "vitest";

import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { HandoffError } from "../../../server/utils/agent/http/errors";
import { executeDesignRequest } from "../../../server/services/agent/implementation/execute-design.service";
import { sendResultEmail } from "../../../scripts/send-design-ready-email.mjs";
import type { Database } from "../../../types/supabase/database";
import {
  reserveAnalysis,
  finishAnalysis,
} from "../../../server/services/agent/requirements/design-drafts.service";
import {
  reserveTechnicalDesignJob,
  markTechnicalJobDispatched,
  claimTechnicalDesignJob,
  failTechnicalDesignJob,
  finishTechnicalDesignJob,
  recordTechnicalDesignPublication,
  getTechnicalDesignJobForDraft,
  expireStaleTechnicalDesignJob,
} from "../../../server/services/agent/implementation/technical-design-jobs.service";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const claudeModel = "claude-test";
const anthropic = { apiKey: "test-key" };

// Stand-in for the Anthropic model lookup.
function claudeModelInfo(input: RequestInfo | URL) {
  if (String(input) !== `https://api.anthropic.com/v1/models/${claudeModel}`) return;
  return Response.json({ type: "model", id: claudeModel, max_input_tokens: 200_000, max_tokens: 32_000 });
}

// Successful handoff fixtures must include authoritative implementation usage.
async function settleImplementation(client: ReturnType<typeof localClient>, id: string, owner: string) {
  const { budgetMessages } = await import("../../../server/services/agent/budget/messages.service");
  vi.stubEnv("AI_DESIGN_BUDGET_TOKENS", "2000000");
  const events = [
    { type: "message_start", message: { type: "message", id: "msg_fixture", model: claudeModel, usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  await budgetMessages(
    { model: claudeModel, apiKey: anthropic.apiKey, outputCap: 8192 },
    client, id, owner, { model: claudeModel, messages: [], max_tokens: 1000, stream: true }, undefined,
    async (input) => {
      if (String(input) === "https://api.anthropic.com/v1/messages/count_tokens")
        return Response.json({ input_tokens: 10 });
      return claudeModelInfo(input) ?? new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
    },
  );
}

function localClient() {
  const url = process.env.BUDGET_POSTGREST_URL ?? process.env.SUPABASE_URL!;
  const transport = fetch;
  assert.ok(
    ["127.0.0.1", "localhost"].includes(
      new URL(url).hostname,
    ),
    "Only local Supabase may be used",
  );
  return createClient<Database>(
    url,
    process.env.SUPABASE_SERVICE_ROLE_KEY ?? "fake",
    {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: (input, init) => {
        if (!process.env.BUDGET_POSTGREST_URL) return transport(input, init);
        const headers = new Headers(init?.headers);
        headers.delete("authorization");
        return transport(String(input).replace("/rest/v1/", "/"), { ...init, headers });
      } },
    },
  );
}

async function createDesignRequest(
  client: ReturnType<typeof localClient>,
  userId: string,
) {
  const { data: request, error } = await client
    .from("design_requests")
    .insert({
      canva_user_id: userId,
      design_image: "https://project.supabase.co/storage/v1/object/public/website_designs/design.png",
      instructions: "Make the gallery blue.",
      requirements: [],
      ambiguities: [],
      clarifying_questions: [],
    })
    .select("id")
    .single();
  assert.ifError(error);
  assert.ok(request);
  return request;
}

async function createReadyDraft(
  client: ReturnType<typeof localClient>,
  requestId: string,
  userId: string,
) {
  const submissionId = randomUUID();
  await reserveAnalysis(client, {
    requestId,
    userId,
    submissionId,
    baseVersion: 0,
    payloadHash: randomUUID(),
    limit: 4,
  });
  return finishAnalysis(client, {
    requestId,
    userId,
    submissionId,
    answers: [],
    limit: 4,
    analysis: {
      response: "The gallery design is ready for implementation.",
      requirements: ["Make the gallery blue."],
      ambiguities: [],
      clarifying_questions: [],
      ready: true,
      plan: {
        steps: [
          {
            id: "step-1",
            action: "Make the gallery blue.",
            target: "/gallery",
          },
        ],
      },
    },
  });
}

test("a failed Implementation keeps its verified publication for handoff", async () => {
  const client = localClient();
  const userId = `technical-publication-${randomUUID()}`;
  const design = await createDesignRequest(client, userId);
  const config = {
    token: "test-token",
    repository: "owner/repository",
    repositoryId: "123",
    workflowRef: "master",
    sourceRef: "master",
    backendUrl: "https://backend.example",
    model: "gpt-5.4",
    promptVersion: "image-implementation-v1",
  };
  const head = "b".repeat(40);
  try {
    const ready = await createReadyDraft(client, design.id, userId);
    const { job } = await reserveTechnicalDesignJob(client, {
      requestId: design.id,
      userId,
      repositorySha: "a".repeat(40),
      model: config.model,
      promptVersion: config.promptVersion,
    });
    const run = { runId: String(Date.now()) + "4", runAttempt: 1 };
    await claimTechnicalDesignJob(client, job.id, run);
    await settleImplementation(client, design.id, userId);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      state: "open",
      head: { sha: head, ref: `agent/design-${design.id}`, repo: { full_name: config.repository } },
    }));

    await assert.rejects(recordTechnicalDesignPublication(client, job.id, run, {
      prNumber: 17, head: "c".repeat(40),
    }, config), { statusCode: 403 });
    await recordTechnicalDesignPublication(client, job.id, run, { prNumber: 17, head }, config);
    await assert.rejects(recordTechnicalDesignPublication(client, job.id, run, {
      prNumber: 18, head,
    }, config), { statusCode: 409 });
    await failTechnicalDesignJob(client, job.id, run);

    const result = await getTechnicalDesignJobForDraft(client, ready.draft!.id);
    assert.equal(result?.status, "failed");
    assert.equal(result?.published_pr_number, 17);
    assert.equal(result?.published_head_sha, head);
  } finally {
    await client.from("design_requests").delete().eq("id", design.id);
  }
});

test("technical jobs require a ready draft and reserve only one job per draft", async () => {
  const client = localClient();
  const userId = `technical-reservation-${randomUUID()}`;
  const request = await createDesignRequest(client, userId);
  const input = {
    requestId: request.id,
    userId,
    repositorySha: "a".repeat(40),
    promptVersion: "1",
    model: "test-model",
  };
  try {
    const notReady = await client.rpc("reserve_technical_design_job", {
      p_request_id: input.requestId,
      p_user_id: userId,
      p_repository_sha: input.repositorySha,
      p_prompt_version: input.promptVersion,
      p_model: input.model,
    });
    assert.equal((notReady.data as { state: string }).state, "not_ready");

    const ready = await createReadyDraft(client, request.id, userId);
    const jobs = await Promise.all([
      reserveTechnicalDesignJob(client, input),
      reserveTechnicalDesignJob(client, input),
    ]);
    assert.equal(jobs.filter((job) => job.created).length, 1);
    assert.equal(jobs[0]!.job.id, jobs[1]!.job.id);

    const foreign = await client.rpc("reserve_technical_design_job", {
      p_request_id: request.id,
      p_user_id: "someone-else",
      p_repository_sha: input.repositorySha,
      p_prompt_version: "1",
      p_model: "test-model",
    });
    assert.equal((foreign.data as { state: string }).state, "not_found");
    const forbidden = await client
      .from("technical_design_jobs")
      .update({ status: "completed" })
      .eq("id", jobs[0]!.job.id);
    assert.ok(forbidden.error, "Only lifecycle RPCs may mutate planning jobs");
    assert.ok(ready.draft);
  } finally {
    await client.from("design_requests").delete().eq("id", request.id);
  }
});

test("a job whose run never finished is failed after the timeout", async () => {
  const client = localClient();
  const userId = `technical-expiry-${randomUUID()}`;
  const request = await createDesignRequest(client, userId);
  try {
    await createReadyDraft(client, request.id, userId);
    const { job } = await reserveTechnicalDesignJob(client, {
      requestId: request.id,
      userId,
      repositorySha: "a".repeat(40),
      promptVersion: "1",
      model: "test-model",
    });
    const fresh = await expireStaleTechnicalDesignJob(client, job);
    assert.equal(fresh.status, "dispatching");

    const expired = await expireStaleTechnicalDesignJob(client, job, 0);
    assert.equal(expired.status, "failed");
    assert.equal(expired.error, "GitHub workflow did not finish in time.");
  } finally {
    await client.from("design_requests").delete().eq("id", request.id);
  }
});

test("technical job claim is bound to one run and completion is validated and idempotent", async () => {
  const client = localClient();
  const userId = `technical-lifecycle-${randomUUID()}`;
  const request = await createDesignRequest(client, userId);
  try {
    const ready = await createReadyDraft(client, request.id, userId);
    assert.ok(ready.draft);
    const input = {
      requestId: request.id,
      userId,
      repositorySha: "a".repeat(40),
      promptVersion: "1",
      model: "test-model",
    };
    const { job } = await reserveTechnicalDesignJob(client, input);
    const run = { runId: String(Date.now()), runAttempt: 1 };
    await markTechnicalJobDispatched(client, job.id, run.runId);
    assert.equal(
      (await claimTechnicalDesignJob(client, job.id, { ...run, runAttempt: 2 }))
        .claimed,
      false,
    );
    assert.equal(
      (
        await claimTechnicalDesignJob(client, job.id, {
          ...run,
          runId: run.runId + "1",
        })
      ).claimed,
      false,
    );
    const claims = await Promise.all([
      claimTechnicalDesignJob(client, job.id, run),
      claimTechnicalDesignJob(client, job.id, run),
    ]);
    assert.equal(claims.filter((claim) => claim.claimed).length, 1);
    const claimed = claims.find((claim) => claim.claimed)!;
    assert.deepEqual(
      claimed.designRequest!.requirements,
      ready.draft.requirements,
    );
    assert.deepEqual(claimed.designRequest!.plan, ready.draft.plan);
    assert.equal(claimed.job!.repository_sha, input.repositorySha);
    const wrongRun = await client.rpc("finish_technical_design_job", {
      p_job_id: job.id,
      p_run_id: run.runId + "1",
      p_run_attempt: 1,
    });
    assert.equal(wrongRun.data, false);
    await settleImplementation(client, request.id, userId);
    assert.deepEqual(
      await finishTechnicalDesignJob(client, job.id, run),
      { success: true },
    );
    const duplicate = await client.rpc("finish_technical_design_job", {
      p_job_id: job.id,
      p_run_id: run.runId,
      p_run_attempt: 1,
    });
    assert.equal(duplicate.data, true);
    assert.equal(
      (await getTechnicalDesignJobForDraft(client, ready.draft!.id))!.status,
      "completed",
    );
    assert.equal(
      (await claimTechnicalDesignJob(client, job.id, run)).claimed,
      false,
    );

    await client.from("design_requests").delete().eq("id", request.id);
    // Cascade deletion removes jobs together with the source request.
    assert.equal(
      await getTechnicalDesignJobForDraft(client, ready.draft!.id),
      null,
    );
  } finally {
    await client.from("design_requests").delete().eq("id", request.id);
  }
});

for (const dispatchOutcome of ["rejected", "uncertain"] as const) {
  test(`approval preserves a ${dispatchOutcome} dispatch without sending another workflow`, async () => {
    const client = localClient();
    const userId = `technical-dispatch-${randomUUID()}`;
    const { data: request, error } = await client
      .from("design_requests")
      .insert({
        canva_user_id: userId,
        design_image: "https://project.supabase.co/storage/v1/object/public/website_designs/design.png",
        instructions: "Make gallery blue",
        requirements: [],
        ambiguities: [],
        clarifying_questions: [],
      })
      .select("id")
      .single();
    assert.ifError(error);
    assert.ok(request);
    try {
      const submissionId = randomUUID();
      await reserveAnalysis(client, {
        requestId: request.id,
        userId,
        submissionId,
        baseVersion: 0,
        payloadHash: "dispatch-hash",
        limit: 4,
      });
      const ready = await finishAnalysis(client, {
        requestId: request.id,
        userId,
        submissionId,
        answers: [],
        limit: 4,
        analysis: {
          response: "The gallery design is ready for implementation.",
          requirements: ["Make gallery blue"],
          ambiguities: [],
          clarifying_questions: [],
          ready: true,
          plan: {
            steps: [
              { id: "step-1", action: "Make gallery blue", target: "/gallery" },
            ],
          },
        },
      });
      const planningConfig = {
        token: "test-token",
        repository: "owner/repository",
        repositoryId: "123",
        workflowRef: "master",
        sourceRef: "master",
        backendUrl: "https://backend.example",
        model: claudeModel,
        anthropic,
        promptVersion: "image-implementation-v1",
      };
      const originalFetch = globalThis.fetch;
      let githubCalls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const model = claudeModelInfo(input);
        if (model) return model;
        const url = new URL(String(input));
        if (url.hostname !== "api.github.com")
          return originalFetch(input, init);
        githubCalls++;
        if (url.pathname.includes("/git/ref/heads/agent/design-"))
          return new Response(null, { status: 404 });
        if (url.pathname.includes("/commits/"))
          return new Response(JSON.stringify({ sha: "d".repeat(40) }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        if (dispatchOutcome === "uncertain")
          throw new TypeError("Network error");
        return new Response("Rejected", { status: 403 });
      });
      const code = (expected: string) => (error: unknown) =>
        error instanceof HandoffError && error.code === expected;
      await assert.rejects(
        executeDesignRequest(client, request.id, userId, planningConfig),
        code(
          dispatchOutcome === "rejected"
            ? "DISPATCH_FAILED"
            : "DISPATCH_UNCONFIRMED",
        ),
      );
      const job = await getTechnicalDesignJobForDraft(client, ready.draft!.id);
      assert.ok(job);
      assert.equal(
        job.status,
        dispatchOutcome === "rejected" ? "failed" : "dispatching",
      );
      await assert.rejects(
        executeDesignRequest(client, request.id, userId, planningConfig),
        code(
          dispatchOutcome === "rejected"
            ? "PLANNING_FAILED"
            : "DISPATCH_UNCONFIRMED",
        ),
      );
      assert.equal(
        githubCalls,
        3,
        "Approval must not redispatch an existing job",
      );
      if (dispatchOutcome === "uncertain") {
        // The first dispatch may have succeeded before the response was lost.
        const claim = await claimTechnicalDesignJob(client, job.id, {
          runId: String(Date.now()) + "8",
          runAttempt: 1,
        });
        assert.equal(claim.claimed, true);
        const replay = await executeDesignRequest(
          client,
          request.id,
          userId,
          planningConfig,
        );
        assert.equal(replay.status, "running");
        assert.equal(replay.jobId, job.id);
        assert.equal(githubCalls, 3);
      } else {
        assert.equal(
          (
            await claimTechnicalDesignJob(client, job.id, {
              runId: String(Date.now()) + "7",
              runAttempt: 1,
            })
          ).claimed,
          false,
        );
      }
    } finally {
      await client.from("design_requests").delete().eq("id", request.id);
    }
  });
}

test("approval dispatches a ready draft once and records the GitHub run ID", async () => {
  const client = localClient();
  const userId = `technical-success-${randomUUID()}`;
  const { data: request, error } = await client
    .from("design_requests")
    .insert({
      canva_user_id: userId,
      design_image: "https://project.supabase.co/storage/v1/object/public/website_designs/design.png",
      instructions: "Make gallery blue",
      requirements: [],
      ambiguities: [],
      clarifying_questions: [],
    })
    .select("id")
    .single();
  assert.ifError(error);
  assert.ok(request);
  try {
    const submissionId = randomUUID();
    await reserveAnalysis(client, {
      requestId: request.id,
      userId,
      submissionId,
      baseVersion: 0,
      payloadHash: "successful-dispatch-hash",
      limit: 4,
    });
    const ready = await finishAnalysis(client, {
      requestId: request.id,
      userId,
      submissionId,
      answers: [],
      limit: 4,
      analysis: {
        response: "The gallery design is ready for implementation.",
        requirements: ["Make gallery blue"],
        ambiguities: [],
        clarifying_questions: [],
        ready: true,
        plan: {
          steps: [
            { id: "step-1", action: "Make gallery blue", target: "/gallery" },
          ],
        },
      },
    });
    const planningConfig = {
      token: "test-token",
      repository: "owner/repository",
      repositoryId: "123",
      workflowRef: "master",
      sourceRef: "master",
      backendUrl: "https://backend.example",
      model: "claude-sonnet-4-5",
      anthropic,
      promptVersion: "image-implementation-v1",
    };
    const originalFetch = globalThis.fetch;
    let githubCalls = 0;
    let claudeAvailable = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.href === "https://api.anthropic.com/v1/models/claude-sonnet-4-5") {
        return claudeAvailable
          ? Response.json({ type: "model", id: "claude-sonnet-4-5-20250929", max_input_tokens: 200_000, max_tokens: 32_000 })
          : new Response(null, { status: 404 });
      }
      if (url.hostname !== "api.github.com") return originalFetch(input, init);
      githubCalls++;
      if (url.pathname.includes("/git/ref/heads/agent/design-"))
        return new Response(null, { status: 404 });
      if (url.pathname.includes("/commits/"))
        return new Response(JSON.stringify({ sha: "e".repeat(40) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      return new Response(JSON.stringify({ workflow_run_id: 789 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await assert.rejects(
      executeDesignRequest(client, request.id, userId, planningConfig),
      { code: "PLANNING_NOT_CONFIGURED" },
    );
    assert.equal(githubCalls, 0);
    claudeAvailable = true;

    const approval = await executeDesignRequest(
      client,
      request.id,
      userId,
      planningConfig,
    );
    const job = await getTechnicalDesignJobForDraft(client, ready.draft!.id);

    assert.deepEqual(approval, {
      success: true,
      requestId: request.id,
      draft_version: ready.draft!.version,
      jobId: job!.id,
      status: "queued",
    });
    assert.equal(job!.status, "queued");
    assert.equal(job!.model, "claude-sonnet-4-5-20250929");
    claudeAvailable = false;
    assert.deepEqual(await executeDesignRequest(client, request.id, userId, {
      ...planningConfig, model: "replacement-model",
    }), approval);
    assert.equal(job!.github_run_id, "789");
    assert.equal(githubCalls, 3, "Check the Design branch, resolve the base and dispatch once");
  } finally {
    await client.from("design_requests").delete().eq("id", request.id);
  }
});

function implementGallery(context: Awaited<ReturnType<typeof claimTechnicalDesignJob>>) {
  const directory = mkdtempSync(join(tmpdir(), "design-implementation-"));
  const source = join(directory, "source");
  const input = join(directory, "technical-design-job");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: source, encoding: "utf8" });
  try {
    mkdirSync(join(source, "app/pages"), { recursive: true });
    mkdirSync(input);
    const image = readFileSync(resolve("public/apple-touch-icon.png"));
    writeFileSync(join(input, "input.json"), JSON.stringify(context));
    writeFileSync(join(input, "design.png"), image);
    writeFileSync(join(input, "image.json"), JSON.stringify({
      sha256: createHash("sha256").update(image).digest("hex"),
      width: image.readUInt32BE(16), height: image.readUInt32BE(20),
    }));
    execFileSync(
      process.execPath,
      [resolve("scripts/prepare-design-execution.mjs")],
      {
        env: {
          ...process.env,
          RUNNER_TEMP: directory,
          GITHUB_WORKSPACE: directory,
          TECHNICAL_EXECUTION_PROMPT_FILE: resolve(
            "server/utils/agent/prompts/execute-technical-instructions.ts",
          ),
        },
      },
    );
    git("init", "--quiet");
    git("config", "user.name", "Integration Test");
    git("config", "user.email", "test@example.test");
    writeFileSync(
      join(source, "app/pages/gallery.vue"),
      "<template>Gallery</template>\n",
    );
    git("add", ".");
    git("commit", "--quiet", "-m", "Base gallery");
    // Deterministic agent output; the real patch validator and commit steps still run.
    writeFileSync(
      join(source, "app/pages/gallery.vue"),
      '<template><main class="blue">Gallery</main></template>\n',
    );
    const patch = join(directory, "changes.patch");
    writeFileSync(patch, git("diff", "--binary"));
    git("restore", ".");
    execFileSync(
      process.execPath,
      [resolve("scripts/validate-design-patch.mjs"), patch],
      { cwd: source },
    );
    git("commit", "--quiet", "-m", "Implement approved gallery");
    assert.match(git("show", "HEAD:app/pages/gallery.vue"), /class="blue"/);
    assert.ok(
      readFileSync(join(input, "execution-prompt.txt"), "utf8").includes(
        JSON.stringify(context.designRequest!.requirements),
      ),
    );
    return git("rev-parse", "HEAD").trim();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const outcome of ["ready", "failure"] as const) {
  test(`approved technical job completes its ${outcome} flow`, async () => {
    const client = localClient();
    const userId = `email-flow-${randomUUID()}`;
    const design = await createDesignRequest(client, userId);
    const config = {
      token: "test-token",
      repository: "owner/repository",
      repositoryId: "123",
      workflowRef: "master",
      sourceRef: "master",
      backendUrl: "https://backend.example",
      model: claudeModel,
      anthropic,
      promptVersion: "technical-instructions-v1",
    };
    const originalFetch = globalThis.fetch;
    const json = (value: unknown) => new Response(JSON.stringify(value));
    let designSha = "a".repeat(40);
    const request = async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(String(input));
      if (url.hostname !== "api.github.com")
        throw new Error(`Unexpected external request: ${url.origin}`);
      if (url.pathname.endsWith("/dispatches"))
        return json({ workflow_run_id: 789 });
      if (url.pathname.endsWith("/pulls/17"))
        return json({
          state: "open",
          head: { sha: designSha, ref: `agent/design-${design.id}`, repo: { full_name: config.repository } },
        });
      if (url.pathname.includes("/git/ref/heads/agent/design-"))
        return new Response(null, { status: 404 });
      if (url.pathname.includes("/commits/"))
        return json({ sha: "e".repeat(40) });
      throw new Error(`Unexpected GitHub request: ${url.pathname}`);
    };
    try {
      await createReadyDraft(client, design.id, userId);
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) =>
        String(input).startsWith("https://api.github.com/")
          ? request(input)
          : claudeModelInfo(input) ?? originalFetch(input, options),
      );
      const approval = await executeDesignRequest(
        client,
        design.id,
        userId,
        config,
      );
      const jobId = approval.jobId;
      const worker = { runId: "789", runAttempt: 1 };
      const claimed = await claimTechnicalDesignJob(client, jobId, worker);
      assert.equal(claimed.claimed, true);
      if (outcome === "ready") {
        await settleImplementation(client, design.id, userId);
        designSha = implementGallery(claimed);
        await recordTechnicalDesignPublication(client, jobId, worker, { prNumber: 17, head: designSha }, config);
        await finishTechnicalDesignJob(client, jobId, worker);
      } else {
        await failTechnicalDesignJob(client, jobId, worker);
      }
      const { data: job } = await client.from("technical_design_jobs").select("*").eq("id", jobId).single();
      assert.equal(job!.status, outcome === "ready" ? "completed" : "failed");
      assert.equal(job!.published_pr_number, outcome === "ready" ? 17 : null);
      if (outcome === "ready") {
        // CI passed: the artist gets the PR link for this job.
        const sent: { url: string; options: RequestInit }[] = [];
        await sendResultEmail(
          {
            TECHNICAL_JOB_ID: jobId,
            DESIGN_RESULT: "pass",
            PR_NUMBER: String(job!.published_pr_number),
            GITHUB_REPOSITORY: config.repository,
            RESEND_API_KEY: "key",
            RESEND_FROM_EMAIL: "Portfolio <updates@example.com>",
            ARTIST_EMAIL: "artist@example.com",
          },
          async (url: string, options: RequestInit) => {
            sent.push({ url, options });
            return new Response("{}");
          },
        );
        assert.equal(sent.length, 1);
        assert.equal(sent[0]!.url, "https://api.resend.com/emails");
        const email = JSON.parse(String(sent[0]!.options.body));
        assert.equal(email.subject, "Preview ready for approval");
        assert.deepEqual(email.to, ["artist@example.com"]);
        assert.match(email.text, /github\.com\/owner\/repository\/pull\/17/);
      }
    } finally {
      await client.from("design_requests").delete().eq("id", design.id);
    }
  });
}

test("preview feedback creates two revisions of the published build, then hands off", async () => {
  const client = localClient();
  const userId = `preview-feedback-${randomUUID()}`;
  const design = await createDesignRequest(client, userId);
  const branchTip = "b".repeat(40);
  const run = { runId: String(Date.now()) + "8", runAttempt: 1 };
  const feedback = (message: string) =>
    client
      .rpc("submit_preview_feedback", {
        p_design_id: design.id,
        p_repository_sha: branchTip,
        p_feedback: message,
      })
      .then(({ data, error }) => {
        assert.ifError(error);
        return data as { state: string; job_id?: string };
      });
  const publish = async (jobId: string, workflow: typeof run, head: string) => {
    const { data, error } = await client.rpc("record_technical_design_publication", {
      p_job_id: jobId,
      p_run_id: workflow.runId,
      p_run_attempt: 1,
      p_pr_number: 17,
      p_head_sha: head,
    });
    assert.ifError(error);
    assert.equal(data, true);
    await finishTechnicalDesignJob(client, jobId, workflow);
  };
  try {
    const ready = await createReadyDraft(client, design.id, userId);
    const { job } = await reserveTechnicalDesignJob(client, {
      requestId: design.id,
      userId,
      repositorySha: "a".repeat(40),
      model: claudeModel,
      promptVersion: "image-implementation-v1",
    });
    await claimTechnicalDesignJob(client, job.id, run);
    await settleImplementation(client, design.id, userId);
    assert.equal((await feedback("Adjust the blue")).state, "unavailable");
    await publish(job.id, run, "a".repeat(40));

    const submissions = await Promise.all([
      feedback("Adjust the blue"),
      feedback("Adjust the blue"),
    ]);
    assert.deepEqual(submissions.map(({ state }) => state).sort(), ["created", "received"]);
    const revisionId = submissions.find(({ state }) => state === "created")!.job_id!;
    const { data: revision } = await client.from("technical_design_jobs").select("*").eq("id", revisionId).single();
    assert.equal(revision?.revision, 1);
    assert.equal(revision?.feedback, "Adjust the blue");
    assert.equal(revision?.repository_sha, branchTip);
    assert.equal((await getTechnicalDesignJobForDraft(client, ready.draft!.id))?.id, job.id);
    assert.equal((await feedback("Adjust it again")).state, "received");

    const revisedRun = { runId: run.runId + "1", runAttempt: 1 };
    await claimTechnicalDesignJob(client, revisionId, revisedRun);
    await settleImplementation(client, design.id, userId);
    await publish(revisionId, revisedRun, "c".repeat(40));
    const second = await feedback("Make it lighter");
    assert.equal(second.state, "created");
    const secondRun = { runId: run.runId + "2", runAttempt: 1 };
    assert.equal((await claimTechnicalDesignJob(client, second.job_id!, secondRun)).job?.revision, 2);
    await settleImplementation(client, design.id, userId);
    await publish(second.job_id!, secondRun, "d".repeat(40));
    assert.equal((await feedback("Another change")).state, "manual_review");
    const { data: handoff } = await client.from("technical_design_jobs").select("*")
      .eq("design_analysis_id", job.design_analysis_id).eq("revision", 3).single();
    assert.equal(handoff?.status, "failed");
    assert.equal(handoff?.feedback, "Another change");
  } finally {
    await client.from("design_requests").delete().eq("id", design.id);
  }
});

test("discard and feedback cannot both start work for the same design", async () => {
  const client = localClient();
  const userId = `discard-${randomUUID()}`;
  const artistId = randomUUID();
  const design = await createDesignRequest(client, userId);
  const head = "b".repeat(40);
  const discard = () => client.rpc("begin_design_discard", {
    p_design_id: design.id, p_head: head, p_artist_id: artistId,
  });
  const feedback = () => client.rpc("submit_preview_feedback", {
    p_design_id: design.id, p_repository_sha: head, p_feedback: "Make the gallery darker.",
  });

  try {
    await createReadyDraft(client, design.id, userId);
    const { job } = await reserveTechnicalDesignJob(client, {
      requestId: design.id, userId, repositorySha: "a".repeat(40),
      model: claudeModel, promptVersion: "image-implementation-v1",
    });
    const run = { runId: `${Date.now()}81`, runAttempt: 1 };
    await claimTechnicalDesignJob(client, job.id, run);
    const publication = await client.rpc("record_technical_design_publication", {
      p_job_id: job.id, p_run_id: run.runId, p_run_attempt: run.runAttempt, p_pr_number: 17, p_head_sha: head,
    });
    assert.ifError(publication.error);
    assert.equal(publication.data, true);

    const activePreview = await client.rpc("get_design_publication", { p_design_id: design.id }).single();
    assert.ifError(activePreview.error);
    assert.equal(activePreview.data?.revision_active, true);
    const whileRunning = await discard();
    assert.ifError(whileRunning.error);
    assert.equal(whileRunning.data, "busy");
    await settleImplementation(client, design.id, userId);
    await finishTechnicalDesignJob(client, job.id, run);

    const [discardResult, feedbackResult] = await Promise.all([discard(), feedback()]);
    assert.ifError(discardResult.error);
    assert.ifError(feedbackResult.error);
    const revision = feedbackResult.data as { state: string; job_id?: string };
    if (revision.state === "created" && revision.job_id) {
      assert.equal(discardResult.data, "busy");
      const revisionRun = { runId: `${Date.now()}82`, runAttempt: 1 };
      await claimTechnicalDesignJob(client, revision.job_id, revisionRun);
      await failTechnicalDesignJob(client, revision.job_id, revisionRun);
      const afterRevision = await discard();
      assert.ifError(afterRevision.error);
      assert.equal(afterRevision.data, "recorded");
    } else {
      assert.equal(discardResult.data, "recorded");
      assert.deepEqual(revision, { state: "discarded" });
    }

    const afterDiscard = await feedback();
    assert.ifError(afterDiscard.error);
    assert.deepEqual(afterDiscard.data, { state: "discarded" });
    const repeated = await discard();
    assert.ifError(repeated.error);
    assert.equal(repeated.data, "discarded");
    const audit = await client.from("design_requests")
      .select("discarded_at, discarded_by").eq("id", design.id).single();
    assert.ifError(audit.error);
    assert.equal(audit.data?.discarded_by, artistId);
    assert.ok(audit.data?.discarded_at);
  } finally {
    await client.from("design_requests").delete().eq("id", design.id);
  }
});
