# Analysis and clarification budget (#43)

- Analysis and clarification share the Design update budget with Implementation and automated preview revisions. Unused allowance stays available to later stages.
- Set server-only `AI_DESIGN_BUDGET_TOKENS` to a positive whole number. Missing or invalid values prevent creating an allowance. Each update keeps the allowance stored when its budget row was created.
- Paid analysis and clarification require `NUXT_AI_PROVIDER=anthropic`, `NUXT_AI_MODEL`, `NUXT_ANTHROPIC_API_KEY`, and `NUXT_AI_MAX_OUTPUT_TOKENS`. Unsupported settings stop before inference. The deterministic test provider needs only `NUXT_AI_PROVIDER=test` and a token allowance.
- The existing initial submission UUID is the canonical update ID. Initial retries keep it; clarification uses the owned request ID. Budget RPCs recheck the authenticated owner. A new update has a new allowance.
- One `design_budgets` row stores the token allowance, usage totals by stage, stop reason and one hold. No completed-call history or model content is stored. `inspect_budget` is the internal inspection boundary; it includes the held amount and stage totals. Only service_role can invoke it.
- Admission and settlement lock that row. Independent updates remain independent. An overlap returns conflict without changing the active hold. Settlement uses its matching request ID; duplicates and stale IDs cannot clear a newer hold.
- A failed token count prevents inference. If a sent call has no confirmed output usage, charge the counted input and full output cap. A crash before settlement leaves the in-flight record for developer review.
- Budget stops preserve the existing immutable draft, retain the update identity, return `BUDGET_STOP` with developer-contact guidance, appear on request reload and prevent approval/implementation dispatch. Clarification UI disables further work for this outcome.

## Token reservation

- Count the input with Anthropic using the same model, prompt, and images as inference. Reserve that count plus output up to the configured cap and remaining allowance. Stop before inference if fewer than 16 output tokens fit.
- Settle using the preflight input count plus reported output tokens. Anthropic's preflight count is an estimate. The Design update allowance measures tokens, and the provider invoice depends on pricing.

## Verification and local reproduction

- `npm test`, `npm run lint`, `npm run typecheck` cover the backend.
- `npm run test:integration -- tests/integration/database/design-budget.test.ts` uses local Supabase, or a disposable local PostgreSQL/PostgREST instance via `BUDGET_POSTGREST_URL`. The latter removes the Supabase URL prefix and test authorization header at the database transport boundary; it never fakes SQL or RPC results. It must run with a local service_role matching Supabase's BYPASSRLS permissions.
- Apply the existing design_requests, versioned design drafts and analysis-response migrations, plus the new budget migration, to that disposable instance. `psql ... -f tests/database/design-budget.sql` independently verifies the transaction interface and rolls back test data.
- For local Canva, set `NUXT_AI_PROVIDER=test` and `AI_DESIGN_BUDGET_TOKENS=5100`. Start a fresh update with one design image. The test model returns its usual questions and records 5,100 simulated tokens. Submit clarification with text answers to reach Budget stop, then reload to check that the draft is still available.
- The automated requirements workflow covers the test model with real local Supabase storage, and the budget suite covers usage above the reserved bound.
- Worker transport, bypass isolation, workflow completion and partial implementation artifact preservation belong to subsequent tickets #44–#46; this slice does not establish the complete feature-wide guarantee.
