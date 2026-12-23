# Prompt 13: Jujutsu workspace integration

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Inspect `src/tools/jj.mjs`, `src/session/jj-checkpoints.mjs`, and `test/jj-native.test.mjs`. Trace status, conflicts, checkpoints, undo and rollback. Use only disposable test repositories for mutations; do not restore or undo operations in a user's workspace. Distinguish read-only status from process-tier mutation.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
node --test test/jj-native.test.mjs
```
