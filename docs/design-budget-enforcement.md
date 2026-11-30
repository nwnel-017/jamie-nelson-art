# Enforcement acceptance (#46)

- Branch starts exactly at `dd35c2f57a6ba29d0bb832a12baaadd43c68ece7`; integration ancestry verified. No subagents, paid inference, shared data changes, pushes, deployment or issue/PR changes.
- **Acceptance is incomplete. Keep PR #47 draft.** This evidence does not establish the parent spending guarantee.

## Runtime fix

- Reproduced a real startup failure with the downloaded, pinned Action bundle: `codex-args` rejects `features.multi_agent` under a protected safety strategy. The previous implementation/review/repair arguments could never start Codex.
- Moved disabled agent features into each existing trusted home config; removed protected CLI overrides. Explicitly disable hosted web search there. Repository shell tools and the existing restricted browser MCP remain available.
- TDD: execution-prompt preparation failed on missing disabled web-search configuration, then passed after the change. Review/repair config coverage also passes. Logs: `/tmp/design-budget-46-{red-config,green-config,red-action,green-action}.log`.
- The green Action smoke deliberately uses an empty home and a non-listening controlled loopback provider. It demonstrates argument acceptance, then repeatedly cannot connect and was terminated; it is **not** successful inference or Linux isolation evidence.

## Executed local acceptance

- `npm ci` — passed in this worktree.
- `npm run check` — passed root lint and Nuxt typecheck.
- `npm test` — 130 passed.
- `npm run build` — passed. Existing missing Supabase configuration and Lottie/build warnings remain.
- `BUDGET_POSTGREST_URL=http://127.0.0.1:55446 BUDGET_CLI_PROXY=/tmp/design-budget-spike-bin/codex-responses-api-proxy-aarch64-apple-darwin npm run test:integration -- tests/integration/design-budget.test.ts tests/integration/technical-design-jobs.integration.test.ts` — 45 passed.
- `psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5432 -d budget45 -f tests/database/design-budget.sql` — passed; fixture rolls back.
- Database inspected as local disposable `budget45`, PostgreSQL 15.18. PostgREST 16.6 started using `DYLD_LIBRARY_PATH=/opt/homebrew/opt/postgresql@15/lib` and the existing disposable config. No migration changes needed.
- Initial integration attempt could not connect to the stopped HTTP adapter; that was infrastructure failure, not TDD red evidence. Restarted adapter before recording results.
- Logs: `/tmp/design-budget-46-{install,check,test,build,integration,sql,crash,postgrest}.log`.

The real HTTP worker endpoint tests now reject combined hosted tool routes (web search, image generation, remote MCP), forged update/stage fields and alternate model/base URL settings before fake upstream forwarding. Existing tests reject foreign job credentials, stale run/head context, unsupported state references and overlapping calls without disturbing the admitted call. Real CLI/proxy 0.169.0 exercises follow-ups, forced compaction and dropped-stream retries through the thin endpoint, shared service and real SQL. Application analysis/clarification share that balance directly.

New subprocess tests invoke the production application model boundary and kill the entire process after durable reservation, both before forwarding and after a controlled upstream has received the request. New clients see the same held amount, no spending reset and no later clarification forwarding. Foreign settlement cannot clear the hold. SQL coverage also delivers duplicate settlement and stale uncertainty against a newer hold: spending stays unchanged, the newer reservation survives and status stays running. Existing lifecycle tests block false completion, later review/repair and successful handoff on unknown usage/exhaustion; existing patch-export tests retain committed, staged and untracked work. No request-history table added.

## Actual worker test route — unrun

- `.github/workflows/design-budget-acceptance.yml` runs the same pinned Action, CLI/proxy 0.169.0 and Linux `drop-sudo` controls as production, in separate read-only/workspace-write jobs. Only a fake scoped token is supplied; no provider key is injected.
- A controlled Responses fixture instructs the real CLI to execute `tests/helpers/design-budget-bypass.mjs`. The probe attempts direct and alternate endpoints, raw TCP (including the transport needed for WebSocket), provider-key environment access, auth-file reads and Docker socket access, while requiring local git inspection to work. The host requires the probe success marker in a subsequent real CLI request and zero unauthorized upstream traffic. Missing tool execution or a failed probe fails acceptance. Artifact upload retains host evidence.
- This route has **not** run on GitHub: task authorization prohibits pushing this branch. Local Docker availability was inspected, but no deployed-equivalent Linux Action runner was provisioned. Mac loopback tests do not substitute for that run.
- The new route isolates execution/credential controls with a controlled Responses fixture; it does not yet combine those controls with real application authorization/SQL, forced compaction, retries or the review browser containers. The local production-service suite covers those transport/accounting scenarios separately. Combined Linux/shared-service and browser-boundary acceptance remains required.
- Full Supabase 17 storage/workflow integration, live OIDC issuance and independent final review remain unrun. No skipped acceptance is represented as passing.

## Provider evidence and remaining blocker

Official sources revisited 2026-11-30:

- [GPT-4.1](https://developers.openai.com/api/docs/models/gpt-4.1), [GPT-5.4](https://developers.openai.com/api/docs/models/gpt-5.4), [Responses controls](https://developers.openai.com/api/reference/resources/responses/methods/create): model context, tier, token rates and output ceiling support the conservative profiles recorded in the analysis/implementation evidence. Output ceiling includes reasoning; cached input is priced once. GPT-5.4 long-context rates are reserved conservatively even for short context.
- [Vision accounting](https://developers.openai.com/api/docs/guides/images-vision): image inputs are token billed; GPT-5.4 patch accounting has a 1.2 multiplier, GPT-4.1 uses tiles. Current reservation assumes the model's full input-context bound covers all billable input tokens. Authoritative confirmation that this also bounds every image billing/rounding case remains necessary; usage fixtures cannot prove it.
- [Token counting](https://developers.openai.com/api/docs/guides/token-counting): counting includes request structure. This implementation makes no counting request and reserves full context instead, so no counting charge is authorized or assumed free.
- [Error semantics](https://developers.openai.com/api/docs/guides/error-codes): failures/timeouts describe recovery, not a contractual invoice cap covering provider-internal attempts, disconnections or repeated processing. No authoritative assurance for those cases was established. No cancellation/refund/idempotency inference is used.
- [Pinned Action validation](https://github.com/openai/codex-action/blob/bdf19a4a223ec2549a3e2274a0cf61556bc07675/src/runCodexExec.ts), [proxy configuration](https://github.com/openai/codex-action/blob/bdf19a4a223ec2549a3e2274a0cf61556bc07675/src/writeProxyConfig.ts): protected arguments and local Responses routing verified against source and the bundle.

Unsupported providers, tiers, endpoints, provider state, hosted billable tools and unknown usage remain fail-closed. Ambiguous failed/disconnected inference retains its full durable hold and prevents another attempt; valid settled calls remain usable. The missing authoritative invoice bound is a concrete acceptance/deployment blocker, not justification to declare every supported request permanently unsupported or to claim the strict ceiling proven. Obtain authoritative provider evidence and execute the combined Linux boundary acceptance before final acceptance or marking the root PR ready.
