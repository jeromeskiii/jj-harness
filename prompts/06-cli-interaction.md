# Prompt 06: Headless CLI and chat

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Inspect `src/cli/main.mjs` and its tests. Trace `run`, `chat`, argument validation, exit codes, and bounded JSON event output. This project has a headless CLI and readline chat; do not assume an Ink/React UI exists or build one without a separate request. Fix only a demonstrated problem.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
node --test test/cli-options.test.mjs test/loop.e2e.test.mjs
```
