# Implementation budget (#44)

## Behavior and configuration

- Implementation runs Claude Code in GitHub Actions. Its Messages calls go through the backend gateway (`/api/agent/technical-jobs/[id]/implementation/v1/messages`), which reserves, forwards and settles each call with `budgetMessages`. Analysis and clarification enforce the budget through the shared model factory. Named budget RPCs use a single `design_budgets` row as the accounting authority.
- Each implementation job resolves its immutable `design_request_id`. Workflow reruns cannot claim another attempt; authorization and completion never create a new update identity or allowance.
- Set server-only `AI_DESIGN_WORKER_SECRET` to a random secret of at least 32 characters. Keep it and `NUXT_ANTHROPIC_API_KEY` on the backend. Set `AI_DESIGN_BUDGET_TOKENS` for new design updates.
- Set `NUXT_IMPLEMENTATION_MODEL` (a Claude model), `NUXT_ANTHROPIC_API_KEY` and `NUXT_PLANNING_INPUT_TOKEN_BOUND`. The bound must cover the model's full context window. `NUXT_AI_MAX_OUTPUT_TOKENS` caps output per call. The gateway only accepts the model recorded on the claimed job.
- The trusted `budget` endpoint verifies existing GitHub OIDC workflow identity and the claimed job/run relationship, then issues a one-hour, job/run-scoped authorization. The gateway verifies that authorization and rechecks the running job; request body fields grant no authority.
- Claude Code receives the scoped authorization instead of the provider key. Optional features, non-streaming fallback and tool search are disabled.
- Only streaming Messages requests for the job's model with local tools and base64 images are admitted. Hosted tools, file references, 1M-context betas and unknown top-level options stop before forwarding. WebSocket upgrades cannot send inference.
- Reservations persist before the upstream send. Every follow-up and retry crosses the same sequential gate. An overlap, including repeated authorization, cannot replace or stop a valid active call.
- The service buffers at most 32 MiB of SSE until the stream ends, settles durably, then releases the response. This intentionally delays streaming output. Upstream failures, dropped streams, missing usage or the 15-minute upstream timeout retain the full hold and stop the update. There is no gateway retry. `invoke-model.mjs` sets Claude Code's `API_TIMEOUT_MS` to 16 minutes so the client outlasts the gateway timeout.
- A downstream disconnect does not cancel the provider operation or release its hold. Processing can still settle final usage; process termination leaves the durable hold unresolved. Cancellation is never assumed to cancel billing.
- Publication checks persisted budget state before changing the branch/PR. Backend reporting and the SQL completion function also require running budget status, no active hold and settled Implementation usage. A zero process exit cannot override missing usage.
- Trusted patch export/upload runs with `always()`, retains artifacts for 30 days, and includes committed, staged and untracked changes relative to the execution base. Existing branch/PR state survives a Budget stop. Export is bounded to 50 MiB; the existing publisher applies its stricter patch validation.
- Persisted job errors use the existing Budget stop developer-contact message. Request reload uses the existing stopped-budget artist UI.

## Token reservation

- Each call reserves the input bound plus an output cap up to the configured maximum, adjusted for the remaining allowance.
- Settlement uses provider-reported usage. Cache writes and reads count as input; cache reads are also recorded as cached.

## Limits

- Integration tests use a disposable PostgreSQL/PostgREST pair with fake provider responses. They do not prove provider billing behavior.
- GitHub-hosted execution, live OIDC issuance and actual-boundary bypass acceptance are not covered by local tests.

## Verification follow-up (#45)

Design verification uses the same budget row. See [verification budget](design-budget-review.md).
