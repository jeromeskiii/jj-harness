# Prompt 09: Agent loop and provider seam

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Trace the minimal turn/step loop through `src/loop/`, `src/runtime/hooks.mjs`, and `src/llm/`. Inspect streaming, retry, tool-call pairing, stop decisions, and error handling using mock or replay providers. Preserve deterministic session validation and existing retry limits.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
node --test test/llm.test.mjs test/loop.e2e.test.mjs
```
