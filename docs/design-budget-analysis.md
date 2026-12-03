# Analysis and clarification budget (#43)

- Analysis and clarification share the Design update budget with Implementation, Design verification, and repair. Unused allowance stays available to later stages.
- Set server-only `AI_DESIGN_BUDGET_TOKENS` to a positive whole number. Missing or invalid values prevent creating an allowance. Each update keeps the allowance stored when its budget row was created.
- Paid analysis and clarification require `NUXT_AI_PROVIDER=chat-completions`, `NUXT_AI_MODEL`, `NUXT_PROVIDER_BASE_URL`, `NUXT_AI_API_KEY`, `NUXT_AI_INPUT_TOKEN_BOUND`, and `NUXT_AI_MAX_OUTPUT_TOKENS`. Unsupported settings stop before inference. The deterministic test provider needs only `NUXT_AI_PROVIDER=test` and a token allowance.
- The existing initial submission UUID is the canonical update ID. Initial retries keep it; clarification uses the owned request ID. Budget RPCs recheck the authenticated owner. A new update has a new allowance.
- One `design_budgets` row stores the token allowance, usage totals by stage, stop reason and one hold. No completed-call history or model content is stored. `inspect_budget` is the internal inspection boundary; it includes the held amount and stage totals. Only service_role can invoke it.
- Admission and settlement lock that row. Independent updates remain independent. An overlap returns conflict without changing the active hold. Settlement uses its matching request ID; duplicates and stale IDs cannot clear a newer hold.
- Uncertain responses, failed HTTP requests, redirects, malformed usage, database failures and disconnects never trigger automatic inference retries. A persisted hold never expires. After a process crash, an unresolved hold blocks admission indefinitely; developer intervention is required. Missing database connectivity prevents inference even when the stop cannot itself be saved.
- Budget stops preserve the existing immutable draft, retain the update identity, return `BUDGET_STOP` with developer-contact guidance, appear on request reload and prevent approval/implementation dispatch. Clarification UI disables further work for this outcome.

## Token reservation

- The configured input bound must cover all inputs the selected model accepts, including attached images. The configured output cap is sent via `max_completion_tokens`, which includes reasoning tokens. [Chat Completions request controls](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
- The adapter reserves the full input bound and output cap before forwarding. If the next reservation exceeds the remaining allowance, it stops before inference. Validated usage replaces the reservation with reported input plus output tokens. Cached tokens are part of input.
- The full hold remains after an ambiguous failure or disconnect. Local fixtures verify the reservation and settlement rules. The allowance measures tokens. Provider invoices depend on the selected provider, model, and rates.

## Verification and local reproduction

- `npm test`, `npm run lint`, `npm run typecheck` cover the backend.
- `npm run test:integration -- tests/integration/database/design-budget.test.ts` uses local Supabase, or a disposable local PostgreSQL/PostgREST instance via `BUDGET_POSTGREST_URL`. The latter removes the Supabase URL prefix and test authorization header at the database transport boundary; it never fakes SQL or RPC results. It must run with a local service_role matching Supabase's BYPASSRLS permissions.
- Apply the existing design_requests, versioned design drafts and analysis-response migrations, plus the new budget migration, to that disposable instance. `psql ... -f tests/database/design-budget.sql` independently verifies the transaction interface and rolls back test data.
- For local Canva, set `NUXT_AI_PROVIDER=test` and `AI_DESIGN_BUDGET_TOKENS=5100`. Start a fresh update with one design image. The test model returns its usual questions and records 5,100 simulated tokens. Submit clarification with text answers to reach Budget stop, then reload to check that the draft is still available.
- The automated requirements workflow covers the test model with real local Supabase storage, and the budget suite covers usage above the reserved bound.
- Worker transport, bypass isolation, workflow completion and partial implementation artifact preservation belong to subsequent tickets #44–#46; this slice does not establish the complete feature-wide guarantee.
