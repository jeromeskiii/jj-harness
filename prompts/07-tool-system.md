# Prompt 07: Tool registry and permissions

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Inspect `src/tools/builtin.mjs`, `registry.mjs`, and `src/runtime/permissions.mjs`. Compare declarations, schemas, permission tiers, and mutation tracking with observed behavior; preserve per-call approval and path restrictions. Do not execute mutating tools against a real workspace.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
node src/cli/main.mjs tools
node --test test/tools-permissions.test.mjs
```
