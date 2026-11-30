# Independent review round 1 response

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
- PostgREST: `BUDGET_POSTGREST_URL=http://127.0.0.1:55446 BUDGET_CLI_PROXY=/tmp/design-budget-spike-bin/codex-responses-api-proxy-aarch64-apple-darwin npm run test:integration -- tests/integration/design-budget.test.ts tests/integration/technical-design-jobs.integration.test.ts` passed: 54 tests, including real CLI/proxy 0.169.0, compaction and stream retry cases.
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
