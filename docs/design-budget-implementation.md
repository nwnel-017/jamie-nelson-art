# Implementation budget (#44)

## Behavior and configuration

- Implementation uses `budgetResponse` for the provider call and settlement. Analysis and clarification enforce the budget through the shared model factory. Named budget RPCs use a single `design_budgets` row as the accounting authority.
- Each implementation job resolves its immutable `design_request_id`. Workflow reruns cannot claim another attempt; authorization and completion never create a new update identity or allowance.
- Set server-only `AI_DESIGN_WORKER_SECRET` to a random secret of at least 32 characters. Keep it and `NUXT_AI_API_KEY` on the backend. Set `AI_DESIGN_BUDGET_TOKENS` for new design updates.
- Set `NUXT_PLANNING_CODEX_MODEL` and `NUXT_PLANNING_INPUT_TOKEN_BOUND` for implementation and review workers. Supply `NUXT_PROVIDER_BASE_URL` and `NUXT_AI_MAX_OUTPUT_TOKENS` for forwarding. The worker authorizes the model recorded on the claimed job.
- The trusted `budget` endpoint verifies existing GitHub OIDC workflow identity and the claimed job/run relationship, then issues a one-hour, job/run-scoped authorization. Its signed JWT is wrapped in base64url because the pinned proxy rejects dots in credentials. The Responses endpoint verifies that authorization and rechecks the running job; request body IDs/stages grant no authority.
- The implementation Action is pinned to its existing commit and CLI/proxy version `0.169.0`. It receives scoped authorization instead of the provider key and uses the custom Responses URL. Optional agent features are disabled.
- Only stateless HTTP Responses requests, reviewed models, default tier and local function/custom tools are admitted. Hosted tools, provider-state references, background requests and unknown top-level options stop before forwarding. Other routes and WebSocket upgrades cannot send inference.
- Reservations persist before the upstream send. Every CLI follow-up, compaction and retry crosses the same sequential gate. An overlap, including repeated authorization, cannot replace or stop a valid active call.
- The service buffers at most 32 MiB of SSE until EOF and a single validated terminal usage event, settles durably, then releases the response. This intentionally delays streaming output. Upstream failures, dropped streams, malformed/duplicate terminal usage or the five-minute timeout retain the full hold and stop the update. There is no gateway retry.
- A downstream disconnect does not cancel the provider operation or release its hold. Processing can still settle authoritative final usage; process termination leaves the durable hold unresolved. Cancellation is never assumed to cancel billing.
- Publication checks persisted budget state before changing the branch/PR. Backend reporting and the SQL completion function also require running budget status, no active hold and settled Implementation usage. A zero process exit cannot override missing usage.
- Reporting waits for publication, avoiding a race that could mark the job completed before publication checks. Review/repair budget integration remains #45.
- Trusted patch export/upload runs with `always()`, retains artifacts for 30 days, and includes committed, staged and untracked changes relative to the execution base. Existing branch/PR state survives a Budget stop. Export is bounded to 50 MiB; the existing publisher applies its stricter patch validation.
- Persisted job errors use the existing Budget stop developer-contact message. Request reload uses the existing stopped-budget artist UI; existing failure notifications already direct the artist to the developer. No new recovery/settings UI was added.

## Token reservation

- The configured input bound must cover text, tools, and images for the selected model. The reservation adds an output cap up to the configured maximum, adjusted for the remaining allowance.
- Settlement uses provider-reported input and output usage. Cached input counts once and output includes reasoning. [Responses controls](https://developers.openai.com/api/reference/resources/responses/methods/create)
- Supported requests use the configured HTTPS endpoint, default tier, disabled storage and truncation, and no conversation or previous-response references. [HTTP streaming](https://developers.openai.com/api/docs/guides/streaming-responses)
- The [pinned Action](https://github.com/openai/codex-action/blob/bdf19a4a223ec2549a3e2274a0cf61556bc07675/action.yml) installs matching CLI and proxy versions and uses the configured Responses endpoint.

## Historical implementation verification

- Baseline ancestry: worktree HEAD and `feature/ai-token-budget` were both `aad8334ce54e6b84b070ef89a2aa11dd84943f73`. New branch: `feature/design-budget-44`.
- TDD: observed failing regressions for missing runtime pinning, SQL accepting completion with missing usage, absent partial export, and unresolved provider references returning success. Each passed after its implementation slice. Initial streaming test setup failures were infrastructure failures, not valid behavioral red evidence.
- `npm test`: **129 passed**. Includes authenticated GitHub identity coverage, approved image/requirements execution, worker reporting and partial export with committed/staged/untracked work.
- `npm run check`: root lint and typecheck passed. `npm run build`: production build passed. Build warnings include missing local Supabase configuration and existing Lottie eval usage.
- Local integration command with current test paths: `BUDGET_CLI_PROXY=/path/to/0.169.0/proxy BUDGET_POSTGREST_URL=http://127.0.0.1:55446 npm run test:integration -- tests/integration/database/design-budget.test.ts tests/integration/database/design-worker-budget.test.ts tests/integration/database/implementation-jobs.test.ts`.
- Integration: **33 passed** across the budget/worker and existing job-lifecycle suites.
- Integration uses a new, disposable PostgreSQL 15.18 cluster on `127.0.0.1:55445` and PostgREST 16.6 on port 55446. Only the HTTP database prefix/auth transport is adapted; SQL/accounting is real. Paid provider fetches are deterministic fakes.
- Real installed `codex-cli 0.169.0` and the official matching proxy traversed the authenticated worker endpoint and shared SQL. Tests verified tool follow-ups, forced compaction metadata, dropped streams/retries, missing usage, foreign authorization, overlapping admission, retained holds and blocked false completion.
- The existing SQL transaction regression passed via `psql ... -f tests/database/design-budget.sql` and rolled back its fixture.
- Local command logs: `/tmp/design-budget-44-root-checks.log`, `/tmp/design-budget-44-integration-checks.log`. No paid API call was made.

## Inherited evidence and limits

- #43/root reported 127 root tests, 15 budget integrations and successful lint/typecheck/build at the integration baseline. Those historical results are distinct from the checks executed above.
- The existing budget migration was edited: context confirms it has only been applied to disposable databases during this session. No shared/production migration or data was changed.
- Full Docker/Supabase 17 storage workflow was not run. The disposable PostgreSQL/PostgREST tests do not establish that full-stack acceptance.
- Local CLI tests use an empty temporary home, read-only local workspace and fake credentials. GitHub-hosted execution, live OIDC issuance, Action isolation and actual-boundary bypass acceptance have not been executed here; #46 remains required. Root identity tests use fake JWKS, not GitHub's live token service.
- Offline usage fixtures verify reservation and settlement with simulated usage. Provider availability, token reporting, and actual hosted acceptance still need separate verification.
- Review/repair workers are unchanged (#45). This slice does not establish the full feature-wide spending guarantee or authorize deployment.
- No agents were spawned. No PR was created/pushed, issue closed, deployment performed, production/shared data modified or paid inference requested.

## Review/repair follow-up (#45)

Review/repair now use the same budget service and row. See [review/repair evidence](design-budget-review.md) for authorization, dispatch, preservation, executed checks and remaining acceptance limits. The #44 statements above describe the original integration evidence; review/repair are no longer unchanged.
