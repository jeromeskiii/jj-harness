# Prompt 11: MCP explorer safety

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Review the local adapter and inherited explorer in `mcp-server/src/`, plus HTTP/serverless entrypoints. Check STDIO protocol isolation, directory boundaries, symlinks, bounded results, and the authentication/listening defaults. The local jj-harness integration is a server, not a harness MCP client. Use synthetic fixtures; do not deploy or expose a server publicly.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
./mcp-server/node_modules/.bin/tsc -p mcp-server/tsconfig.jjh.json
node --test test/mcp-server.test.mjs
./mcp-server/node_modules/.bin/tsc -p mcp-server/tsconfig.json --noEmit
```
