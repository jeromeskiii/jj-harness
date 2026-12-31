# Prompt 05: Provider configuration and secrets

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Trace `src/runtime/config.mjs` and the OpenAI and Anthropic adapters. Check configuration validation, redaction, and error handling against the requested issue using mocks. Never print or open local credential files; do not send a live request unless the user authorizes it. Do not change authentication behavior by adding stubs.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
node --test test/cli-options.test.mjs test/redaction.test.mjs test/llm.test.mjs
```
