# Prompt 01: Environment and baseline

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Inspect `package.json`, the README quickstart, and `src/runtime/doctor.mjs`. Verify Node and jj availability, identify optional Docker and provider prerequisites, and establish the offline baseline. Do not install packages or load credentials automatically. Explain any missing prerequisite and keep existing lockfiles and local environment files intact.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
node --version
jj --version
node src/cli/main.mjs doctor --json
npm run lint:imports
```
