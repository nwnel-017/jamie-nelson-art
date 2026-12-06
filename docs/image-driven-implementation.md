# Image-driven implementation

Implementation of the image-driven design flow from [issue #28](https://github.com/nwnel-017/jamie-nelson-art/issues/28), with the verification and handoff updates from [issue #61](https://github.com/nwnel-017/jamie-nelson-art/issues/61).

## Flow

1. Analyze the design image and clarify requirements with the artist.
2. Approve the requirements and answers as the scope.
3. Supply the actual image and approved scope to the implementation agent.
4. Inspect relevant code, make a short plan, and implement presentation changes.
5. Open or update a PR through the existing isolated publishing step.
6. Run automated checks, code review, and browser inspection of the local app.
7. Report the result on the exact commit reviewed by the single automated pass.
8. Hand the PR to the developer, who handles any follow-up edits, review, and merge.

## Rules

- Remove separate technical instructions generation and its output artifact.
- Implementation and review receive the same approved image, requirements, and answers.
- Deliver image pixels through supported image input; a URL in prompt text is insufficient.
- Stop if the agent cannot view the image.
- Explicit approved requirements override conflicting image details.
- Use image details only within approved scope.
- Verify a viewport matching the supplied reference.
- Defer desktop-only responsive adaptation and new mobile verification behavior to [issue #26](https://github.com/nwnel-017/jamie-nelson-art/issues/26).
- Compare meaningful layout, spacing, typography, color, and imagery differences; allow minor rendering differences.
- Render locally with representative test artwork data.
- Require a report of inspected pages and observations accessible from the PR. Saved screenshots are optional.
- Rendering failure means verification is incomplete and requires human attention.
- Keep presentation-only patch restrictions and existing privileged publishing boundaries.
- The visual implementation agent must never create or update Supabase migrations. Escalate requests requiring database changes to a human.
- Stop and report unresolved product decisions or changes outside permitted scope.
- Keep routine implementation choices with the agent.
- Defer explicit restart controls and a distinct verified no-change outcome to [issue #27](https://github.com/nwnel-017/jamie-nelson-art/issues/27).

## Implementation plan

- Replace planning/execution prompts and artifacts with approved request context plus the actual image.
- Carry that context through implementation and PR review.
- Simplify workflow dependencies and remove unused technical-output schemas and validation.
- Make only lifecycle/storage/API changes necessary to remove technical planning; preserve existing duplicate-approval protections and user-facing status behavior.
- Defer accurate progress, completion semantics, PR links, and restart controls to issue #27. Existing status may report completion before verification finishes.
- Ask the reviewer to use Computer Use to inspect the fixture-backed local app at the reference size and across representative screen sizes.
- Attach the reference image to review and require browser inspection. Retain its inspection report for human review.
- Tie Design verification to the exact reviewed commit. Later developer pushes receive ordinary CI.
- Update focused tests for image delivery/failure, approved scope, direct Implementation handoff, and rendered Design verification.
- Run relevant tests, lint, typecheck, and production build before opening a PR.

## Implementation details to verify

- Download the approved image from its public Supabase bucket URL before starting Codex, validate it, and attach the local file using `codex exec --image` through the action's `codex-args`.
- Use the same downloaded image for Implementation and review. Do not depend on the agent fetching a URL from prompt text.
- Choose the smallest rendering setup matching existing test infrastructure.
- Treat missing rendering prerequisites as a visible blocker, never a passing check.

## Image input evidence

- [Codex CLI reference](https://developers.openai.com/codex/cli/reference/): `--image` attaches image files to the prompt.
- [Codex exec source](https://github.com/openai/codex/blob/main/codex-rs/exec/src/cli.rs): image inputs are file paths.
- [Pinned Codex action inputs](https://github.com/openai/codex-action/blob/bdf19a4a223ec2549a3e2274a0cf61556bc07675/action.yml): `codex-args` forwards extra arguments to `codex exec`; `codex-version` is optional.
- Recommendation: retain the public bucket as storage, download once in workflow preparation, and attach the downloaded image. A URL included in prompt text is not a documented image attachment mechanism. This recommendation is based on documentation and source inspection.

## Runtime and verification

- The implementation workflow is `implement-design.yml`; dispatch, OIDC, and run validation use that filename. Backend job names remain unchanged.
- Approved context is uploaded by the isolated claim job, retained for 30 days, and passed by originating run ID to verification. Expired or missing context fails closed.
- Generated app code builds and runs inside a container without host mounts or reviewer credentials, on an internal network with isolated gateway mode (no host bridge address), exposed through a trusted fixed-port proxy. The runner must provide a compatible Computer Use backend. Codex compares the design at the reference size and exercises the pages at representative phone and desktop sizes, checking intermediate widths when the layout warrants it.
- Incomplete inspection fails review. The inspection report identifies the commit, local URLs, and any blocking findings.
- The Design verification status on the reviewed commit links the workflow run and its inspection report.
- Publish the PR and record its number and head, then settle Implementation before dispatching Design verification. The Implementation job can complete while Design verification is pending.
- After a terminal outcome, send one email with the PR link when available. Preview availability is tracked on the PR.
- Local checks: `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`, `npm run test:integration` against local Supabase, and `npm run test:e2e`. The Playwright browsing tests exercise the fixture-backed app.
