# Review and repair budget (#45)

- Baseline: `dc99eb69ce1aaa2b30778740a8f78f930d264d06`, ancestor of this ticket branch `t3/budget-aware-review-repair`.
- Review/repair inference uses the existing `budgetResponse`, provider profiles, sequential reservation and settlement. No new ledger or history table.
- The existing budget row now also holds the current worker scope and its settled-call count. Scope binds workflow run/attempt, stage and commit. It is replaced only after completion; old scopes and workflow rerun attempts cannot reset funds or satisfy a new stage's completion.
- Authorization verifies signed GitHub OIDC for the trusted verification workflow, the original implementation run on the canonical job, and the current open PR's repository, design branch and exact head. Scoped Responses credentials have a separate audience from Implementation and cannot choose another job or stage through request data.
- Workers use CLI/proxy 0.169.0 and job-selected models, disable optional agents, and receive only scoped credentials. The provider key stays in Nitro. Actual worker isolation/bypass acceptance remains #46.
- Authorization and subsequent verification dispatch use the same SQL pricing/admission calculation to ensure another bounded request can fit. Publication checks precede branch changes; repair redispatch checks preserve the patch when no further review can fit.
- Review and repair completion require authoritative settled usage for that specific stage/run, running budget status and no hold. A zero exit or old aggregate usage cannot substitute. Ready and successful commit status require the budget gate as well as existing checks, visual evidence and review findings.
- Export/upload of partial repair patches run with `always()`, use the existing exporter (committed/staged/untracked changes), and retain artifacts for 30 days. Failed or stopped repair jobs cannot publish. Existing PRs and branches remain intact. The existing stopped-budget artist view and workflow summary direct the artist to contact the developer.
- Internal `design_budget_action(..., 'inspect')` returns aggregate stage tokens, requests and spending, held reservation, stop reason and current scope. No prompt/response or completed-request history is stored.
- Image/approved-requirements prompts, visual evidence checks and human merge control remain intact.

## Executed checks

- `npm ci` in this isolated worktree.
- Focused workflow TDD: `npx vitest run tests/unit/design-verification.test.mjs` — observed missing runtime pinning/scoped transport regression, then 14 passing tests.
- Database TDD: independent review/repair lifecycle failed against the previous SQL function at authorization, then passed after implementing scope admission. An earlier fake-provider setup failure was corrected before recording behavioral red. Insufficient-review/repair authorization tests failed against the preceding SQL, then passed with shared admission preflight.
- `npm run check` — passed: root ESLint and Nuxt typecheck.
- `npm test` — 130 passed; sandboxed first attempt could not listen on localhost, rerun with local listening enabled.
- `npm run build` — passed: production build. Existing missing local Supabase configuration and Lottie/chunk warnings remain.
- `BUDGET_POSTGREST_URL=http://127.0.0.1:55446 BUDGET_CLI_PROXY=/tmp/design-budget-spike-bin/codex-responses-api-proxy-aarch64-apple-darwin npm run test:integration -- tests/integration/design-budget.test.ts tests/integration/technical-design-jobs.integration.test.ts` — 40 passed: real database and pinned CLI/proxy with fake provider. Includes signed fake OIDC authorization/completion/redispatch over HTTP, forged context/head rejection, one balance across analysis/clarification/implementation/repeated reviews/repair, missing usage, no-call completion, repeated dispatch, insufficient funds and overlap rejection. The existing CLI scenarios exercise follow-ups, compaction and stream failure through the shared service.
- `psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5432 -d budget45 -f tests/database/design-budget.sql` — passed: transactional SQL regression, rolled back.
- Logs: `/tmp/design-budget-45-{check,test,build,integration,sql}.log`; red/green logs: `/tmp/design-budget-45-{red-workflow,green-workflow,red-integration,green-integration,red-stops}.log`.

## Limits

- Integration used a separate disposable `budget45` database cloned from the previous disposable PostgreSQL 15.18 schema, with PostgREST 16.6. The existing this-session migration was edited; only this isolated disposable database received revised functions. No shared/production data changed.
- Full Supabase 17/Docker storage workflow was not executed. This is a local budget/worker lifecycle, not an end-to-end GitHub-hosted run with actual browser evidence and provider invoices.
- Review authorization uses signed fake OIDC/JWKS and fake GitHub PR responses. Live OIDC issuance and actual hosted worker bypass controls require #46. The real CLI suite exercises the shared implementation transport; new review/repair scopes are tested over HTTP, not full hosted Actions.
- Provider invoice behavior, failed/disconnected billing and account-specific availability remain unverified. Offline usage fixtures do not establish those guarantees.
- No paid calls, deploys, pushes, PR creation, issue closures or subagents. Root integration draft PR #47 remains in progress. No independent agent review was requested or performed.
