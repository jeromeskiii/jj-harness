# Prompt 15: Release readiness assessment

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Review `README.md`, `scripts/build-dist.mjs`, `scripts/verify-pack.sh`, and `docs/git-pr-workflow.md`. Identify the release checks, prerequisites, and risks without publishing, pushing, altering CI, or rewriting history. The live smoke needs a provider key and explicit authorization for an external request; report it as not run if unavailable or unauthorized. Build and packaging create artifacts and require appropriate authorization.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
npm run lint:imports
```
