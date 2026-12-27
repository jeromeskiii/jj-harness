# `jj-harness` local MCP integration

`mcp-server/src/jjh-adapter.ts` provides a read-only local Model Context Protocol (MCP) server over STDIO for inspecting this checkout of `jj-harness` (`jjh`). It is compiled to `mcp-server/dist/jjh-adapter.js` using `mcp-server/tsconfig.jjh.json` and reports server name `jj-harness-explorer` with the version from the root `package.json`.

See [README.md](../README.md) for the parent CLI architecture (including the six-module boundary and `jjh tools`), and [mcp-server/README.md](../mcp-server/README.md) for the co-located legacy Claude Code Explorer HTTP/SSE server.

## Design rationale

- **Reuse installed MCP dependencies:** The adapter lives inside `mcp-server/` so it can use `@modelcontextprotocol/sdk` without adding dependencies to the zero-dependency `jj-harness` CLI.
- **No agent-runtime coupling:** No MCP client is added to the harness runtime, no agent tools are executed through MCP, no write or Jujutsu (`jj`) mutation commands are exposed, and no client application is configured automatically.
- **Co-located legacy explorer:** The existing Claude Code Explorer files remain in `mcp-server/` (package name `jj-harness-explorer-mcp`, `main`/`bin` set to `dist/jjh-adapter.js`, scripts `build:jjh` and `start:jjh` in `mcp-server/package.json`; no `mcp:start` script exists in the root `package.json`). Legacy explorer path handling and HTTP defaults were updated so the standalone HTTP server binds to loopback when `MCP_API_KEY` is unset (see [mcp-server/README.md](../mcp-server/README.md)).

## Tools

All six tool schemas set `additionalProperties: false`. Successful calls return `{ content: [{ type: "text", text: JSON.stringify(result) }] }`; failures return `{ isError: true, content: [{ type: "text", text: "Error: ..." }] }`.

| Tool | Allowed scope | Returned payload | Key limits and behavior |
| --- | --- | --- | --- |
| `read_source_file` | `src/` only (no dot segments or hidden dirs) | `{ content }` | Optional inclusive 1-based `startLine`/`endLine` (max `10000000`); rejects files over 512 KiB or containing NUL bytes. |
| `search_source` | `src/` only (skips dotfiles and hidden dirs) | `{ matches: [{ path, line, text }], truncated }` | Case-insensitive literal or unquantified regex (rejects `/[+*?{}()\|\\]/`, max pattern length 256); optional `extension` suffix filter; `maxMatches` default 50 (max 200); lines clipped to 1000 chars. |
| `list_directory` | Repository root (rejects hidden dirs, not dot-prefixed entries) | `{ entries: [{ name, type }] }` | Fails over 2000 entries. Follows a requested symlinked directory if it resolves inside `realRoot`; child symlinks are reported as `type: "symlink"` without recursing. |
| `list_tools` | Built-in tool declarations | `{ tools: [{ name, description, tier, mutates, parameters }] }` | Metadata only; does not return execution source and does not execute tools. |
| `get_tool_source` | One built-in tool by name | `{ name, description, tier, parameters, execute }` | Includes `tool.execute.toString()`. Omits `mutates`. Returns an error for unknown tool names. |
| `get_repository_document` | Repository root, `.md`/`.json` only (no dot segments or hidden dirs) | `{ content }` | Rejects files over 512 KiB or containing NUL bytes. |

## Limits and operational risks

- **Path confinement and exclusions:** `mcp-server/src/jjh-adapter.ts` resolves the repository root relative to its own module path (`../..`), never `process.cwd()`, and validates targets with `realpath()` against `realRoot`. Excluded directory names (`hidden`) are `node_modules`, `dist`, `.git`, and `.jjh`. Relocating the compiled `dist/jjh-adapter.js` outside this checkout breaks root discovery.
- **Search bounds:** Walk caps are `2000` visited files, `512 KiB` per file, and `8 MiB` total bytes read. Encountering a file over the size cap sets `truncated: true` and breaks out of the current directory loop rather than skipping only that file. Unreadable or binary files are skipped.
- **Startup import of `src/tools/builtin.mjs`:** At startup, the adapter dynamically imports `src/tools/builtin.mjs` and calls `createBuiltinTools()` to inspect built-in declarations. Although it never calls `tool.execute()`, top-level side effects or breaking export changes in that module will affect adapter startup.
- **Unquantified regex only:** Regex mode intentionally rejects repetition, alternation, grouping, and escapes to keep matching bounded without adding a native/WASM regex dependency.

## Build, configuration, and verification

Build from the repository root (`build:jjh` runs `tsc -p tsconfig.jjh.json` inside `mcp-server/`):

```bash
npm --prefix mcp-server run build:jjh
```

Register the compiled STDIO server in an MCP client configuration (for example, `claude_desktop_config.json` or `mcp.json`), replacing `/absolute/path/to/jj-harness` with this checkout's absolute path:

```json
{
  "mcpServers": {
    "jj-harness": {
      "command": "node",
      "args": ["/absolute/path/to/jj-harness/mcp-server/dist/jjh-adapter.js"]
    }
  }
}
```

No environment variables or API keys are required. Registering the server does not grant the agent write or process permissions; those remain governed by the harness permission policy when the agent runs.

Verify the adapter and parent repository checks:

```bash
node --test test/mcp-server.test.mjs
npm test
npm run lint:imports
```
