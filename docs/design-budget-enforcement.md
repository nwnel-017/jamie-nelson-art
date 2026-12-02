# Enforcement acceptance (#46)

- Branch starts exactly at `dd35c2f57a6ba29d0bb832a12baaadd43c68ece7`; integration ancestry verified. No subagents, paid inference, shared data changes, pushes, deployment or issue/PR changes.
- **Acceptance is incomplete. Keep PR #47 draft.** Hosted evidence is still required for worker isolation. The feature now enforces a token allowance per update.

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
- `BUDGET_POSTGREST_URL=http://127.0.0.1:55446 BUDGET_CLI_PROXY=/path/to/0.169.0/proxy npm run test:integration -- tests/integration/database/design-budget.test.ts tests/integration/database/implementation-jobs.test.ts` — 45 passed.
- `psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5432 -d budget45 -f tests/database/design-budget.sql` — passed; fixture rolls back.
- Database inspected as local disposable `budget45`, PostgreSQL 15.18. PostgREST 16.6 started using `DYLD_LIBRARY_PATH=/opt/homebrew/opt/postgresql@15/lib` and the existing disposable config. No migration changes needed.
- Initial integration attempt could not connect to the stopped HTTP adapter; that was infrastructure failure, not TDD red evidence. Restarted adapter before recording results.
- Logs: `/tmp/design-budget-46-{install,check,test,build,integration,sql,crash,postgrest}.log`.

The real HTTP worker endpoint tests now reject combined hosted tool routes (web search, image generation, remote MCP), forged update/stage fields and alternate model/base URL settings before fake upstream forwarding. Existing tests reject foreign job credentials, stale run/head context, unsupported state references and overlapping calls without disturbing the admitted call. Real CLI/proxy 0.169.0 exercises follow-ups, forced compaction and dropped-stream retries through the thin endpoint, shared service and real SQL. Application analysis/clarification share that balance directly.

New subprocess tests invoke the production application model boundary and kill the entire process after durable reservation, both before forwarding and after a controlled upstream has received the request. New clients see the same held amount, no usage reset and no later clarification forwarding. Foreign settlement cannot clear the hold. SQL coverage also delivers duplicate settlement and stale uncertainty against a newer hold: recorded usage stays unchanged, the newer reservation survives and status stays running. Existing lifecycle tests block false completion, later review/repair and successful handoff on unknown usage/exhaustion; existing patch-export tests retain committed, staged and untracked work. No request-history table added.

## Actual worker test route — unrun

- `.github/workflows/design-budget-acceptance.yml` runs the same pinned Action, CLI/proxy 0.169.0 and Linux `drop-sudo` controls as production, in separate read-only/workspace-write jobs. Only a fake scoped token is supplied; no provider key is injected.
- A controlled Responses fixture instructs the real CLI to execute `tests/helpers/design-budget-bypass.mjs`. The probe attempts direct and alternate endpoints, raw TCP (including the transport needed for WebSocket), provider-key environment access, auth-file reads and Docker socket access, while requiring local git inspection to work. The host requires the probe success marker in a subsequent real CLI request and zero unauthorized upstream traffic. Missing tool execution or a failed probe fails acceptance. Artifact upload retains host evidence.
- This route has **not** run on GitHub: task authorization prohibits pushing this branch. Local Docker availability was inspected, but no deployed-equivalent Linux Action runner was provisioned. Mac loopback tests do not substitute for that run.
- The new route isolates execution/credential controls with a controlled Responses fixture; it does not yet combine those controls with real application authorization/SQL, forced compaction, retries or the review browser containers. The local production-service suite covers those transport/accounting scenarios separately. Combined Linux/shared-service and browser-boundary acceptance remains required.
- Full Supabase 17 storage/workflow integration, live OIDC issuance and independent final review remain unrun. No skipped acceptance is represented as passing.

## Token bounds and remaining acceptance

- Configure an input-token bound for each provider path that covers all accepted inputs, including images and request structure. The output cap includes reasoning and cached input counts once during settlement. [Responses controls](https://developers.openai.com/api/reference/resources/responses/methods/create) · [Vision accounting](https://developers.openai.com/api/docs/guides/images-vision)
- Invalid requests and uncertain usage stop further calls. An ambiguous failure or disconnect retains its durable reservation. A token allowance does not determine invoice charges.
- Combined Linux worker and browser isolation still requires hosted acceptance. [Pinned Action validation](https://github.com/openai/codex-action/blob/bdf19a4a223ec2549a3e2274a0cf61556bc07675/src/runCodexExec.ts)
