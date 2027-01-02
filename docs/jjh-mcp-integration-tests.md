# jj-harness MCP integration tests — historical RED evidence

> Later implementation note: this document preserves the original RED-phase
> observations below. The adapter now exists; its correct compiled filename is
> `jjh-adapter.js`, and the focused tests also cover the explorer's path checks.
> Follow `mcp-server/README.md` for current build instructions.

Status date: 2026-12-22. This file preserves the failing-contract phase of the
local read-only MCP integration. The adapter is now implemented; the legacy
generic explorer was subsequently retired.

## Files added by this phase

- `test/mcp-server.test.mjs` — contract tests (node:test + real MCP `Client` +
  `StdioClientTransport` against the compiled adapter).
- `mcp-server/tsconfig.jjh.json` — build config for the adapter only:
  `rootDir: src`, `include: ["src/jjh-adapter.ts"]`, `outDir: dist`,
  `module/moduleResolution: NodeNext`, `strict`.
- This scratch evidence doc.

At that stage, `mcp-server/package.json` / `package-lock.json` were deliberately
untouched because the parent task owned dependency updates. The current package
contains only the maintained STDIO adapter.

## Expected implementation (not yet written)

`mcp-server/src/jjh-adapter.ts` → compiled to `mcp-server/dist/jhj-adapter.js`:

- STDIO MCP server, name `jj-harness-explorer`, version tracks the parent
  `package.json` (currently `0.1.6`).
- Project root resolved from the adapter module URL, never `process.cwd()`.
- No harness runtime import, no process execution; declarations come from
  `src/tools/builtin.mjs` (`createBuiltinTools()`) and source text reads.
- Exactly six tools: `read_source_file`, `search_source`, `list_directory`,
  `list_tools`, `get_tool_source`, `get_repository_document`.

## How to build and run

```bash
# one-time dependency setup (not done yet in this workspace)
cd mcp-server && npm install

# build the adapter only
npx tsc -p tsconfig.jjh.json        # emits mcp-server/dist/jhj-adapter.js

# focused tests (from repo root)
node --test test/mcp-server.test.mjs
```

The tests spawn `node` with the absolute compiled file path and `cwd` set to the
system tempdir (outside the repo), proving the adapter resolves the project root
from its module URL. Offline fixtures are created under `<repo>/.jjh/mcp-it-*`
(gitignored) plus one tempdir outside the root for symlink-escape checks, and are
removed by the test's `after()` hook.

## RED evidence (observed)

Command (repo root):

```
node --test test/mcp-server.test.mjs
```

Result: exit 1 — `tests 10, pass 1, fail 9`.

All nine contract tests fail on the precondition gate with the identical message:

```
Error: compiled adapter missing: /Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness/mcp-server/dist/jhj-adapter.js
Build it first: cd mcp-server && npm install && npx tsc -p tsconfig.jjh.json (expected RED until src/jjh-adapter.ts exists and is compiled).
```

The one passing test (`tool calls leave the filesystem unchanged`) is trivially
green while no tool calls have happened; it becomes meaningful once the adapter
runs. Failure attribution is clean: no test-code errors, no assertion noise — the
only red reason is the missing adapter/build.

## What turns it green

1. `mcp-server/npm install` (adds `@modelcontextprotocol/sdk` + `typescript`;
   the test resolves the SDK from the repo root, the mcp-server package context,
   or its `dist/esm` layout, and reports a clear error if unavailable).
2. Implement `mcp-server/src/jjh-adapter.ts` per the design in
   `docs/jjh-mcp-integration.md`.
3. `npx tsc -p tsconfig.jjh.json`, then re-run the focused command above; all 10
   tests must pass, stdout must stay protocol-only (successful stdio framing is
   itself the evidence), and the filesystem-unchanged test must still pass.

## Contract notes for the implementer (assertions define these)

- Success tool results: `{ content: [{ type: 'text', text: <JSON payload> }] }`.
- Tool errors: `result.isError === true` or a protocol rejection mentioning the
  failure (tests accept either).
- `list_tools` payload: `tools[]` entries reflect the real built-ins one-for-one
  (names, `tier`, `mutates`, `parameters` deep-equal the source schemas) and must
  not contain execution-claiming keys (`executed`, `stdout`, `exitCode`, `output`).
- `get_tool_source` takes `{ tool }`; returned text must contain the tool's actual
  `execute` implementation from `src/tools/builtin.mjs` (e.g. `ctx.fs.read`).
- `read_source_file` `{ path, startLine?, endLine? }`: inclusive 1-based range,
  full read must equal the file bytes exactly; outside-root paths (absolute,
  `..` escape, symlink realpath escape) are refused.
- `search_source` `{ pattern, regex?, maxMatches? }`: matches carry `path` and
  1-based `line`; `truncated: true` whenever results exceed the cap; bounded by
  `maxMatches`.
- `list_directory` `{ path }`: returns `entries[]` (names); hides `dist` and
  `node_modules`; inspects symlinks without following them out of the root.
- `get_repository_document` `{ path }`: Markdown/JSON only; content returned
  verbatim; other extensions refused.

## Blockers / open items

- `mcp-server/node_modules` is not installed yet, so the MCP SDK and `tsc` are
  currently unavailable; the RED gate fires before that dependency is needed.
- Parent owns the `mcp-server/package.json` / lockfile update and the adapter
  implementation; this phase added only the failing contract.
