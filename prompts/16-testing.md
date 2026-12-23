# Prompt 16: Full test and import gates

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Use the existing `node:test` suite. Inspect MCP adapter prerequisites and, when the local adapter and its installed dependencies are present, compile it before running the complete suite. Report failures, skips, and missing prerequisites accurately; do not add Vitest or mask failing tests. Use a focused test when diagnosing a failure, then rerun the requested gates.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
./mcp-server/node_modules/.bin/tsc -p mcp-server/tsconfig.jjh.json
npm test
npm run lint:imports
```
