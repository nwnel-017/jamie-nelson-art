# Review and repair spending

Review checks a generated design change before it is marked ready. If review finds issues, repair updates the change and review runs again. Every model call draws from the same budget as analysis, clarification, and implementation.

## How it works

- The backend checks the GitHub workflow identity and current PR commit before issuing credentials for review or repair. The worker receives credentials for that run, stage, and commit. The provider key stays on the backend.
- The backend reserves funds before each model call, then charges the reported usage against the shared balance. Reruns and new review rounds draw from that same balance.
- A stage can finish only after it has recorded usage for its own run and settled its outstanding reservation. Review findings, visual evidence, and the usual checks still determine whether the PR is ready. A human merges the PR.

## When spending stops

If the next call cannot fit or the backend cannot confirm usage, the workflow stops. A stopped repair cannot publish its changes. The workflow attempts to save any partial patch as an artifact for 30 days. The artist sees a message asking them to contact the developer.

Developers can inspect per-stage spending, the current reservation, and the stop reason in the budget record.

## Verification

The integration tests cover review and repair authorization, shared spending, insufficient funds, and missing usage using a local database and simulated provider responses. The [hosted isolation guide](design-budget-enforcement.md) covers the separate runner checks.
