# Prompt 14: Offline development workflows

## Context and boundaries

Work in the jj-harness repository (`/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness`). Read its `AGENTS.md`, README, relevant code and tests first. Inspect the working tree and preserve unrelated work. This project uses Node.js 24+, ESM and `node:test`; do not introduce Bun, a new test framework, or dependencies without approval. Keep the six `src/` module boundaries and the existing fail-closed permission behavior. Do not read or print credentials, rewrite Git history, push, or modify release/configuration files without authorization. Use disposable workspaces for mutation tests. Report what was inspected, changed, validated, and any limitations.

## Task

Use the existing source CLI, mock adapter and replay fixture to inspect the requested development workflow. Work in a newly created temporary directory; fixture replay writes `hello.txt`. Preserve tracked fixtures and write newly recorded examples to scratch paths. Do not add a development runner, edit environment files, or start a live provider without authorization.

## Validation

Run the applicable commands from the repository root. Report any unavailable prerequisite or command that was not run.

```sh
work_dir=$(mktemp -d)
node src/cli/main.mjs replay --fixture fixtures/week1-hello.jsonl --workspace "$work_dir" --yes --json
node src/cli/main.mjs tools
```
