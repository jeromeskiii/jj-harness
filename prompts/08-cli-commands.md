# Prompt 08: CLI command surface

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Map the implemented subcommands and options in `src/cli/main.mjs` to the README and tests. Check usage errors, JSON output, session handling, and unknown arguments. Do not invent slash commands; interactive chat supports its documented exit commands.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
node src/cli/main.mjs --help
node --test test/cli-options.test.mjs test/doctor-sessions.test.mjs
```
