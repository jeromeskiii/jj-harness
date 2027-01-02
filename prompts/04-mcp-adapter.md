# Prompt 04: Local MCP adapter

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Inspect `mcp-server/src/jjh-adapter.ts`, `mcp-server/tsconfig.jjh.json`, and `test/mcp-server.test.mjs`. Verify the local STDIO adapter exposes exploration only, discovers actual built-ins, rejects path escapes, and handles bounded searches. The legacy generic explorer has been retired; keep the package focused on the maintained adapter. Build only the adapter as required for its tests; generated `dist/` is ignored.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
./mcp-server/node_modules/.bin/tsc -p mcp-server/tsconfig.jjh.json
node --test test/mcp-server.test.mjs
```
