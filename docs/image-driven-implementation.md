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

## Image input

- Download the approved image from its public Supabase bucket URL during workflow preparation and validate it.
- `scripts/invoke-model.mjs` attaches the downloaded image to Claude Code's first message as a base64 image block. A URL in prompt text is not an image attachment.

## Runtime and verification

- The implementation workflow is `implement-design.yml`; dispatch, OIDC, and run validation use that filename. Backend job names remain unchanged.
- Publish the PR and record its number and head, then settle Implementation before dispatching CI. Later developer pushes use normal PR CI.
- Implementation failures before publication use the existing failure email. Preview availability is tracked on the PR.
- Local checks: `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`, `npm run test:integration` against local Supabase, and `npm run test:e2e`.
