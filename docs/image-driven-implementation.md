# Image-driven implementation

Implementation of the image-driven design flow from [issue #28](https://github.com/nwnel-017/jamie-nelson-art/issues/28), with the verification and handoff updates from [issue #61](https://github.com/nwnel-017/jamie-nelson-art/issues/61).

## Flow

1. Analyze the design image and clarify requirements with the artist.
2. Approve the requirements and answers as the scope.
3. Supply the actual image and approved scope to the implementation agent.
4. Inspect relevant code, make a short plan, and implement presentation changes.
5. Open or update a PR through the existing isolated publishing step.
6. Run standard CI on the published commit.
7. Email the PR link and CI outcome once the first run finishes, including failed or canceled runs.
8. Hand the PR to the developer, who handles visual review, follow-up edits, and merge.

## Rules

- Remove separate technical instructions generation and its output artifact.
- Deliver image pixels through supported image input; a URL in prompt text is insufficient.
- Stop if the agent cannot view the image.
- Explicit approved requirements override conflicting image details.
- Use image details only within approved scope.
- Keep presentation-only patch restrictions and existing privileged publishing boundaries.
- The visual implementation agent must never create or update Supabase migrations. Escalate requests requiring database changes to a human.
- Stop and report unresolved product decisions or changes outside permitted scope.
- Keep routine implementation choices with the agent.
- Defer explicit restart controls and a distinct verified no-change outcome to [issue #27](https://github.com/nwnel-017/jamie-nelson-art/issues/27).

## Implementation plan

- Replace planning/execution prompts and artifacts with approved request context plus the actual image.
- Simplify workflow dependencies and remove unused technical-output schemas and validation.
- Make only lifecycle/storage/API changes necessary to remove technical planning; preserve existing duplicate-approval protections and user-facing status behavior.
- Defer accurate progress, completion semantics, PR links, and restart controls to issue #27. Existing status may report completion before CI finishes.
- Update focused tests for image delivery/failure, approved scope, direct Implementation handoff, and CI handoff.
- Run relevant tests, lint, typecheck, and production build before opening a PR.

## Implementation details to verify

- Download the approved image from its public Supabase bucket URL before starting Codex, validate it, and attach the local file using `codex exec --image` through the action's `codex-args`.

## Image input evidence

- [Codex CLI reference](https://developers.openai.com/codex/cli/reference/): `--image` attaches image files to the prompt.
- [Codex exec source](https://github.com/openai/codex/blob/main/codex-rs/exec/src/cli.rs): image inputs are file paths.
- [Pinned Codex action inputs](https://github.com/openai/codex-action/blob/bdf19a4a223ec2549a3e2274a0cf61556bc07675/action.yml): `codex-args` forwards extra arguments to `codex exec`; `codex-version` is optional.
- Recommendation: retain the public bucket as storage, download once in workflow preparation, and attach the downloaded image. A URL included in prompt text is not a documented image attachment mechanism. This recommendation is based on documentation and source inspection.

## Runtime and verification

- The implementation workflow is `implement-design.yml`; dispatch, OIDC, and run validation use that filename. Backend job names remain unchanged.
- Publish the PR and record its number and head, then settle Implementation before dispatching CI. Later developer pushes use normal PR CI.
- Implementation failures before publication use the existing failure email. Preview availability is tracked on the PR.
- Local checks: `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`, `npm run test:integration` against local Supabase, and `npm run test:e2e`.
