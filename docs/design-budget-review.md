# Design verification budget

After Implementation, GitHub Actions runs one automated Design verification pass. It draws from the same token allowance as analysis, clarification, and Implementation.

- The backend checks the workflow identity and current PR commit before authorizing Design verification. The worker gets a token scoped to that run and commit. The provider key stays on the backend.
- Before each model call, the backend reserves tokens. When usage is confirmed, it replaces the reservation with the actual token count. A stage must record its usage before it can finish.
- If the next call would exceed the allowance or usage is unknown, the workflow stops. The existing PR and available review evidence are preserved. The artist sees a message to contact the developer.

To investigate a stop, check the design update’s budget record for the stop reason, any open reservation, and usage by stage. A passing review hands the PR back to a human for merge.
