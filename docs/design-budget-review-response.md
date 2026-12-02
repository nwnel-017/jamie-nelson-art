# Independent review round 1 response

This record describes the original monetary implementation and its historical verification. The current implementation uses a token allowance and provider-specific configuration. See [budget behavior](design-budget-analysis.md) and [hosted acceptance](design-budget-enforcement.md).

## Hosted browser startup correction

- Run `46416337541` retained the missing diagnostics: the fixture app returned HTTP 200, while Chromium exited with `chrome_crashpad_handler: --database is required` and both debugger ports refused connections. All six scenarios stopped before agent execution.
- Chromium's [Linux crash documentation](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/docs/linux/debugging_minidump.md) locates crash reports under `XDG_CONFIG_HOME`. Set the browser subprocess's config/cache directories inside the existing writable `/tmp` mount; retain the read-only filesystem, dropped capabilities, network isolation and non-root user.
- Root exercised the corrected startup script in the matching locked local Linux image with the production restrictions: debugger ports 9222/9223 returned HTTP 200 with valid WebSocket URLs, and Crashpad database/font-cache errors disappeared. This is local evidence; the hosted x64 rerun is still required. No provider call was made.

- Implementer: GPT 6.1 Sol. Base: `e6ab3e910c976169f7045d4cac54608ad9fe419f`; clean branch `t3/fix-budget-review-findings`, integration ancestry verified before editing.
- Inputs: `/tmp/design-budget-review-round-1.md`, both referenced independent reports, implementation context and full #42–46 JSON, AGENTS.md, glossary, ADR-0001, implement-spec and TDD skills.
- No subagents, paid calls, production/shared DB mutations, pushes, PR edits, closures or deployment. PR #47 remains draft.

## Findings

| Finding | Response | Status |
| --- | --- | --- |
| Six requirements browser regressions | The harness now replaces the paid Responses transport, uses the real budget service and local Supabase, and supplies the required budget/provider config. Removed the internal model-factory alias. Authoritative failed responses carry usage, preserve drafts and permit retry; browser assertion matches the adapter's existing failure message. All six browser cases pass. | Fixed |
| SIGKILL fixture fails under Supabase CI | Child receives the chosen local DB URL and test-only service key. Only explicit PostgREST mode strips `/rest/v1` and authorization. Supabase keeps both. Both crash cases pass against PostgREST and Supabase. | Fixed |
| Streaming usage inconsistencies release holds | Reject mismatched created/in-progress/response-ID identity, named SSE/data event mismatch, terminal event/status mismatch, error events, trailing events, duplicate/missing terminal events, empty IDs and cached usage above input. Invalid usage retains the hold and stops. Corrected the CLI fake's previously mismatched created/terminal IDs. | Fixed |
| Two Action jobs fail before inference | Official [issue #188](https://github.com/openai/codex-action/issues/188) reproduces this D-Bus ACL error on Ubuntu 26.04; the [runner image source](https://github.com/actions/runner-images/blob/main/README.md) maps `ubuntu-latest` to 26.04. Reviewed workflow source used that alias. Pin only implementation/review/repair Action jobs and acceptance matrix to supported `ubuntu-24.04`. Preserve pinned Action/CLI/proxy, drop-sudo and both sandbox modes. The supplied extracted logs lack the job setup OS banner; diagnosis matches error plus official runner mapping, not a claim to have read that banner. | Fix prepared; GitHub rerun required |
| Combined actual-worker/browser/service coverage absent | Acceptance now starts disposable Supabase, inherited analysis/clarification usage, a scoped real worker endpoint and real shared service/SQL. The actual Action must execute shell bypass probes, a denied arbitrary browser-evaluate call, permitted restricted-browser navigation, and forced compaction. Host requires those observable tool results, compaction metadata, settled stage totals and no unauthorized upstream traffic. Browser uses production image, internal network, fixed proxy and MCP wrapper; fixture page alone is simplified. Missing execution/assertions fail the job. | Executable coverage added; actual Linux run pending |
| Charge bound unproven | Corrected concrete image admission bounds below. Failure/disconnection invoice guarantees remain unavailable from reviewed primary sources. No claim of strict-ceiling acceptance or safe deployment. Existing holds stop subsequent calls; that alone cannot bound the original invoice. | Partially addressed; external blocker remains |
| P3 repeated-mode smell | Left the existing scenario harness intact. New adversarial response cases use one small table; no broad test refactor. | Judgement call; no required standards violation |

## Image and price bounds

Primary sources reviewed 2026-11-30:

- [Vision accounting](https://developers.openai.com/api/docs/guides/images-vision): GPT-5.4 original detail has at most 10,000 patches, a 1.2 image multiplier, and documented possible one-token billing rounding. Reserve **12,001 additional input tokens per image** for every admitted GPT-5.4 detail level. High (2,500 patches) and low (6,144 patches) fit this ceiling. Reject unknown detail levels and file-ID references. At most 1,500 image inputs are admitted.
- The same source documents GPT-4.1 tiles: after resizing, at most eight 512px tiles plus base cost, so reserve **1,445 additional input tokens per image** (85 + 8 × 170). Do not apply the GPT-5.4 multiplier to GPT-4.1 or multiply the price again.
- Reserve these images **in addition to** the entire text-context bound. This avoids relying on the undocumented equivalence of image context consumption and billable image tokens. The service counts images; the same single SQL reservation includes the surcharge. No new ledger or request records.
- [Pricing](https://developers.openai.com/api/docs/pricing) and [GPT-5.4](https://developers.openai.com/api/docs/models/gpt-5.4) still support the existing standard/long-context rates: $2.50/$0.25/$15 and $5/$0.50/$22.50 per million input/cached/output tokens. GPT-4.1 remains $2/$0.50/$8. Long-context uncached rates are reserved; settlement counts cached tokens once.
- [Responses controls](https://developers.openai.com/api/reference/resources/responses/methods/create) define output limits including reasoning. No counting request, hosted paid tool, or unbounded endpoint is authorized.
- [Error documentation](https://developers.openai.com/api/docs/guides/error-codes) discusses failed and timed-out requests but supplies no invoice maximum covering internal processing/retries or disconnections. No refund, cancellation or idempotency assurance is inferred.

**Unresolved strict-ceiling blocker:** no primary evidence establishes that every accepted paid request, including failure/disconnection processing, is invoiced at most the reservation. This response does not silently downgrade the parent guarantee. It also does not turn every supported operation into a permanent failure and call that completion. The P1 affected-operation fail-closed requirement is therefore not fully satisfied; do not deploy or accept #42/#46 until authoritative provider evidence or an independently bounded provider mechanism resolves it. No new production escape or approval toggle was added.

## Executed verification

- `npm ci` passed. Canva harness dependencies installed with `npm ci --prefix canva-app --engine-strict=false`; local Node 26 is outside Canva's declared Node 22/24 range, but its browser harness compiled and ran. CI uses supported Node versions.
- `npm run check` passed (root ESLint and Nuxt typecheck).
- `npm test` passed: 130 tests.
- `npm run build` passed. Existing missing Supabase config and build warnings remain.
- PostgREST: `BUDGET_POSTGREST_URL=http://127.0.0.1:55446 BUDGET_CLI_PROXY=/path/to/0.169.0/proxy npm run test:integration -- tests/integration/database/design-budget.test.ts tests/integration/database/implementation-jobs.test.ts` passed: 54 tests, including real CLI/proxy 0.169.0, compaction and stream retry cases.
- Supabase: `SUPABASE_URL=<isolated-local> SUPABASE_SERVICE_ROLE_KEY=<local-test-key> BUDGET_CLI_PROXY=<pinned-local-proxy> npm run test:integration` passed: 58 tests, all four integration files.
- `TEST_SUPABASE_URL=<isolated-local> TEST_SUPABASE_ANON_KEY=<local-test-key> TEST_SUPABASE_SERVICE_KEY=<local-test-key> npm run test:rls` passed: 25 tests.
- `SUPABASE_URL=<isolated-local> SUPABASE_SERVICE_ROLE_KEY=<local-test-key> npm run test:requirements:e2e` passed: 6 Chromium tests. No skipped browser assertions.
- `psql -v ON_ERROR_STOP=1 ... -f tests/database/design-budget.sql` passed against PostgreSQL 15.18 `budget45` and PostgreSQL 17.11 isolated Supabase; fixture rolls back.
- New acceptance host was smoke-tested locally with a deterministic HTTP client. This proves host setup/scoped endpoint/SQL wiring only; injected tool-result strings are not evidence of actual Action, browser or compaction execution.

TDD evidence: `/tmp/budget-review-red-stream.log` (four new cases fail; SQL already rejected cached overflow), `/tmp/budget-review-red-events.log` (three more envelope cases fail), `/tmp/budget-review-red-image.log` (image hold assertion fails), followed by `/tmp/budget-review-green-integration.log` and `/tmp/budget-review-green-image.log`. The supplied CI logs are the pre-fix crash/browser failure evidence. Green logs: `/tmp/budget-review-{check,test,build,supabase-integration,rls,browser,sql17}.log`.

Database safety: inspected existing local Postgres 15 and restored Supabase 17. Restored stack migration history conflicted (table already existed); did not reset/repair its data. Created `/tmp/budget-review-stack`, project `budget-review`, ports 55321/55322, and applied all branch migrations there. Edited the session migration in place; only its function was replaced on disposable DBs for the image tests. No shared/production application.

## CI expectation and remaining acceptance

- The crash tests should proceed under real Supabase authentication, and the requirements browser suite should pass.
- Ubuntu 24.04 should remove the known D-Bus startup failure. The expanded Action/browser/SQL acceptance is **unrun on GitHub**, not a claimed pass. Root must merge/push and inspect both matrix jobs and artifacts. Live OIDC issuance remains separate from the scoped host smoke.
- Combined actual-boundary stream-retry/exhaustion scenarios are still covered locally through the real CLI/proxy and SQL, not yet by this Linux Action fixture. Full acceptance remains open, alongside the provider invoice bound.
- No independent review of these fixes has run; root will recheck. Prior reports were two independent GPT 6.1 Sol reviews, one round each.

## Spec recheck round 2: worker stop coverage

- Implementer: GPT 6.1 Sol; base `f38acfc7da17d8cd4df0ab8fa2070c52e119ccdc`; branch `t3/acceptance-retry-budget-usage`. No independent review of this slice yet.
- Acceptance keeps both successful sandbox jobs, and adds workspace-write dropped-stream, HTTP 503, missing-usage and exhausted-allowance jobs. Every stop job first requires the inherited analysis/clarification, shell bypass, denied browser evaluation, permitted browser navigation and forced compaction sequence.
- The stop jobs fetch the exact pinned production composite Action and bundle. The only execution changes are selecting a CLI repeater and explicitly asserting the expected Action exit. The repeater invokes the real pinned CLI three times inside **one** production drop-sudo launch: baseline exits 0, stop exits 1, subsequent retry exits 1. The Action explicitly forbids a second drop-sudo launch after removing sudo. All original proxy, credentials, namespace, capability and sandbox controls remain. The independent `cli-exits.json` assertion prevents an early repeater assertion failure from masquerading as an expected Action failure. No `continue-on-error`.
- The same real worker endpoint/service/SQL row handles every request. Host evidence requires exactly one additional provider call after the baseline, unchanged held funds and settled totals for uncertain usage, or a settled full-context charge followed by insufficient funds. Subsequent CLI traffic must reach the worker gate without another provider call. Completion, reauthorization, SQL completion and later-stage dispatch must fail. The trusted production exporter retains the actual tool-written partial file in a patch. No invoice guarantee is inferred.
- Artifacts retain the stop checkpoint, final balances/counters, CLI exits, patch and host log for seven days. Fake provider credentials only; no paid calls or shared/production database writes.

Executed locally:

- `npm run check`: passed; root ESLint and Nuxt typecheck.
- `npm test`: 130 passed. Initial sandboxed run hit loopback `listen EPERM`; rerun with local network access passed.
- `npm run build`: passed, with existing missing Supabase configuration/build warnings.
- Full fake integration suite on inspected disposable `budget-review` Supabase at loopback port 55321: 58 passed, including CLI/proxy 0.169.0 and retry/compaction tests. Log `/tmp/budget-boundary-integration.log`.
- All five new host scenarios smoke-tested with deterministic HTTP input: `/tmp/budget-boundary-smoke-{success,drop,failed,missing,exhausted}.log`. These inject tool-result text and **are host/service/SQL fixture smoke only**, not actual Action/browser/compaction evidence. The new driver fails against the original success-only host (200 instead of expected 422), log `/tmp/budget-boundary-red.log`.
- Downloaded pinned Action preparation and bundle command loading passed. Workflow YAML parsing, shell syntax and `git diff --check` passed.

New startup evidence and remaining acceptance:

- Supplied actual Linux run `46413076350` failed both sandbox jobs at browser readiness, before provider/Action startup. The extracted log `/tmp/design-budget-worker-f38-failure.log` contains no container diagnostics. It does not exercise the previous Ubuntu D-Bus correction.
- Reproduced the app/browser/proxy locally in uniquely named disposable containers with the same read-only filesystems, dropped capabilities, no-new-privileges, PID/tmpfs limits and isolated internal network. App 3010 and Chromium loopback 9222 through internal 9223 to proxy 9222 both returned 200; evidence `/tmp/budget-browser-local-evidence/`. Existing local ARM browser image was used with the current startup script mounted read-only. Exact amd64 image rebuild could not fetch base-image metadata (registry timeout; `/tmp/budget-browser-build.log`). **CI startup cause is not reproduced or fixed.** No speculative network/security relaxation was made.
- Both acceptance and production review now independently probe app/debugger readiness with bounded requests. An EXIT trap captures all three containers' inspect/logs, network inspection, external curl diagnostics, internal loopback/debugger-forwarder probes and proxy DNS/HTTP probes before drop-sudo removes Docker access. Artifacts are retained even if startup prevents creation of `provider.log`.
- Root must run actual Linux CI, inspect startup diagnostics if readiness fails, and then verify all six matrix jobs and their host/CLI/partial-work evidence. Actual combined stop/browser/Action execution remains pending. Live OIDC issuance is separate from this scoped-token fixture. Provider failure/disconnection invoice bounds remain the external unresolved P1; #42/#46 remain unaccepted.


## CI corrections after run 46420151223

- Diagnosis subagent reproduced request-body consumption and namespace rejection using production functions. Four jobs failed HTTP 400 because diagnostics drained the stream; two failed before startup on ECR HTTP 429. The retry wrapper ran and failed its baseline assertion.
- Removed the diagnostic pre-read, admitted one namespace level containing only local function/custom tools, and preserved namespace on fake-provider tool calls. Hosted and nested tools remain rejected before provider contact.
- Browser image acquisition now uses the equivalent Docker Hub official Node image instead of the throttled ECR mirror.
- Executed: lint/typecheck, 131 root tests, production build, focused disposable Supabase namespace settlement test, whitespace check. Namespace regression failed before the fix and passed afterward.
- Broader disposable Supabase integration: 26 passed, 16 failed on pre-existing duplicate `github_run_id=44` fixtures before the changed path; focused settlement passed independently. Old PostgREST port 55446 was unavailable.
- Hosted Linux acceptance has not yet passed. Provider failure/disconnection invoice bounds remain unproven; PR stays draft and #42/#46 remain unaccepted.
- Protocol references: https://developers.openai.com/api/reference/typescript/resources/responses and pinned Codex `rust-v0.169.0/codex-rs/protocol/src/models.rs` (function calls carry `namespace`).


## CI correction after run 46465682226

- Direct completed-job logs confirm drop, missing-usage, and exhaustion scenarios all time out while repeating the bypass probe. Node `spawnSync git` reports EPERM even though its result includes status 0 and Git output; the probe never emits its success marker.
- Replaced only the probe's synchronous Git check with awaited async `execFile`. Repository access remains required; credential, network and Docker-socket assertions are unchanged. Actual Linux sandbox success remains pending CI.
- Merged master’s test reorganization, retaining budget assertions in the moved suites and adjusting the credential-boundary test to expect scoped transport rather than a provider key in the model job.
- Executed after merge: lint/typecheck, 154 tests, helper syntax check and whitespace validation. Production build result recorded below.
- Production build passed. Provider invoice-bound P1 remains unresolved; PR stays draft pending hosted acceptance.


## Master verification-test reorganization

- Merged master 410f94e and resolved its verification-test move. Retained scoped-budget authorization, isolation configuration and failed-completion status assertions in the new suites. Updated publication fixtures to supply their successful readiness result.
- Executed lint/typecheck and full tests: 157 passed, two skipped. Vercel deployment checks are green, but do not establish hosted budget acceptance; the PR remains draft.
- Production build passed after the merge.


## RLS import correction and master browser-test merge

- The RLS job on abd15a7 failed two implementation tests because their dynamic budget-service import still used the old test-directory depth. Corrected the import; all nine implementation database integration tests passed on disposable Supabase.
- Merged master ac12fc9, combining GitHub dispatch stubs with the fake Responses provider and configured allowance in the browser harness.
- Executed lint/typecheck, full tests (157 passed, two skipped), production build. Browser verification uses temporary official Node 24 because Canva rejects the session’s Node 26.
- All 11 Chromium requirements browser tests passed under Node 24; hosted worker acceptance and provider invoice bounds remain unresolved.


## Hosted MCP approval correction

- Failed/missing/exhausted logs on abd15a7 show the bypass probe advances, then repeated `MCP tool call requires approval, but approval policy is never` for browser evaluation. CLI baseline times out before failure injection.
- Acceptance explicitly approves only browser_evaluate and browser_navigate so calls reach the existing inspection wrapper. Evaluation must still be rejected by that wrapper; no rejection assertion was weakened.
- Verified the per-tool approval setting against the pinned Codex rust-v0.169.0 config schema. Executed lint/typecheck, 157 tests (two skipped), workflow YAML parsing and whitespace checks. Linux execution still pending; no production runtime changes or paid calls.
