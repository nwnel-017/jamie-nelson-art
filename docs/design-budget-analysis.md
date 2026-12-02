# Analysis and clarification budget (#43)

- Analysis and clarification share the Design update budget with Implementation, Design verification, and repair. Unused allowance stays available to later stages.
- Set server-only `AI_DESIGN_BUDGET_USD` to a positive decimal USD amount with up to nine fractional digits. Invalid or missing values stop admission.
- Paid analysis and clarification use the existing Chat Completions adapter with `NUXT_AI_PROVIDER=chat-completions`, `NUXT_AI_MODEL=gpt-4.1-2025-04-14`, the server-only API key, and the official OpenAI base URL. Unsupported settings stop before inference.
- The existing initial submission UUID is the canonical update ID. Initial retries keep it; clarification uses the owned request ID. Budget RPCs recheck the authenticated owner. A new update has a new allowance.
- One `design_budgets` row stores nanodollars, stage totals, stop reason and one hold. No completed-call history or model content is stored. `design_budget_action(..., 'inspect')` is the internal inspection boundary; it includes the held amount and stage totals. Only service_role can invoke it.
- Admission and settlement lock that row. Independent updates remain independent. An overlap returns conflict without changing the active hold. Settlement uses its matching request ID; duplicates and stale IDs cannot clear a newer hold.
- Uncertain responses, failed HTTP requests, redirects, malformed usage, database failures and disconnects never trigger automatic inference retries. A persisted hold never expires. After a process crash, an unresolved hold blocks admission indefinitely; developer intervention is required. Missing database connectivity prevents inference even when the stop cannot itself be saved.
- Budget stops preserve the existing immutable draft, retain the update identity, return `BUDGET_STOP` with developer-contact guidance, appear on request reload and prevent approval/implementation dispatch. Clarification UI disables further work for this outcome.

## Reviewed charge bound

Provider assumptions:

- [GPT-4.1 model](https://developers.openai.com/api/docs/models/gpt-4.1): snapshot `gpt-4.1-2025-04-14`, 1,047,576-token context, image/text input, $2/M input, $0.50/M cached input, $8/M output. The model is marked deprecated; availability on a particular account is untested.
- [Chat Completions request controls](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create): `service_tier=default` requests standard pricing. The adapter caps generated tokens, including reasoning, with `max_completion_tokens`. Settlement validates the returned tier and usage.
- [Vision input accounting](https://developers.openai.com/api/docs/guides/images-vision): GPT-4.1 uses token-based image billing at its input rate. Images consume model context. This adapter does not support models with image-token multipliers or separate image generation fees.

Reserve the full input context at the uncached rate, plus 1,445 input tokens per attached image and a fixed cap of 8,192 output tokens. The reservation is $2.160688 without images or $2.163578 with one image. An update can stop with unused allowance when the next reservation does not fit. Revisit the bound if ordinary artist requests regularly stop early.

The adapter sends one request to the official HTTPS Chat Completions endpoint without redirects or hosted tools. Budget settlement prices uncached input, cached input, and output once. A response with validated usage settles before the adapter accepts or rejects its content.

The full hold remains after ambiguous errors even if the server may finish generating after the client disconnects. We assume neither a refund nor server cancellation nor upstream idempotency. Provider documentation supports the context/output bounds and standard token rates; offline tests cannot establish invoice behavior or prove provider compliance with those bounds. No claim is made that client abort cancels billing, that error responses are free, or that an idempotency key prevents repeat charges. Final #42 acceptance still needs provider-side evidence about failed/disconnected request billing and actual worker isolation. No paid call was made for this slice.

## Verification and local reproduction

- `npm test`, `npm run lint`, `npm run typecheck` cover the backend.
- `npm run test:integration -- tests/integration/design-budget.test.ts` uses local Supabase, or a disposable local PostgreSQL/PostgREST instance via `BUDGET_POSTGREST_URL`. The latter removes the Supabase URL prefix and test authorization header at the database transport boundary; it never fakes SQL or RPC results. It must run with a local service_role matching Supabase's BYPASSRLS permissions.
- Apply the existing design_requests, versioned design drafts and analysis-response migrations, plus the new budget migration, to that disposable instance. `psql ... -f tests/database/design-budget.sql` independently verifies the transaction interface and rolls back test data.
- For local Canva, set `NUXT_AI_PROVIDER=test` and `AI_DESIGN_BUDGET_USD=2.164`. Start a fresh update with one design image. The test model returns its usual questions and settles $0.0108 of simulated usage. Submit clarification with text answers to reach Budget stop, then reload to check that the draft is still available.
- The automated requirements workflow covers the test model with real local Supabase storage, and the budget suite covers usage above the reserved bound.
- Worker transport, bypass isolation, workflow completion and partial implementation artifact preservation belong to subsequent tickets #44–#46; this slice does not establish the complete feature-wide guarantee.
