# Prompt 12: Session logs and retention

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Inspect `src/session/log.mjs`, `derive.mjs`, `retention.mjs`, `inventory.mjs`, and related tests. Trace validation, scrub behavior, retention and crash repair. Treat existing session logs as private and immutable; exercise scrub and pruning only on disposable test logs, and never run prune with `--apply` on user data.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
node --test test/session.test.mjs test/retention.test.mjs test/doctor-sessions.test.mjs
```
