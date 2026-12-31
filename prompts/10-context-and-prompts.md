# Prompt 10: Context, compaction, and prompt stability

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Inspect `src/runtime/prompts.mjs`, `compaction.mjs`, runtime hooks, and session derivation. Explain how context, pinned files, compaction, and frozen prompt/template versions interact. Do not change the frozen system prompt or refresh historical fixtures merely to make tests green; identify compatibility consequences and seek explicit approval if a prompt change is required.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
node --test test/llm.test.mjs test/session.test.mjs test/loop.e2e.test.mjs
```
