# jj-harness local MCP integration

> Implementation update: the adapter is now present and built with
> `mcp-server/tsconfig.jjh.json`. The existing explorer's path handling and HTTP
> defaults were also hardened. The plan below describes the original proposal;
> no `mcp:start` package script was added. See `mcp-server/README.md` for the
> actual build and client invocation.
>
> Follow-up: the legacy explorer was later renamed to `jj-harness-explorer`
> with `JJH_SRC_ROOT` and `jj-harness://` resource URIs; `mcp-server/README.md`
> documents the current state.

## Intent

The supplied `mcp-server/` is the Claude Code Explorer, designed to browse the separate Claude Code archive on the desktop. The user approved a local read-only integration for this repository, while preserving that upstream explorer.

## Approach

Keep the original explorer unchanged. Add a project-local STDIO adapter that exposes a narrow set of exploration tools using the installed MCP SDK and the actual source/tool definitions in this repository. Add a package script and a documented client configuration. Do not add an MCP client to jjh's agent runtime, execute agent tools through MCP, grant write/process permissions, change the existing six-module boundary, or register the server in an application automatically.

The implementation uses the existing TypeScript/MCP packages rather than forking the explorer or translating the entire upstream API. Tool discovery and source reads come from the repository located relative to the adapter, independently of the client's working directory.

## Tools

- `read_source_file`: read a UTF-8 source file, with optional inclusive one-based line bounds.
- `search_source`: search source file contents for a literal substring or a bounded regular expression, including the extension-filtered subset.
- `list_directory`: inspect source directories without following directory symlinks.
- `list_tools`: inspect actual built-in tool declarations and execution source, including tier and arguments. Declarations describe capabilities; they do not authorize execution.
- `get_tool_source`: inspect one actual built-in tool's declaration and source implementation.
- `get_repository_document`: read explicitly requested repository Markdown or JSON documentation, distinct from source contents.

## Implementation plan

### 1. Add a failing integration contract

Create `test/mcp-server.test.mjs` and `mcp-server/src/jjh-adapter.ts`. Start with tests for project-local resolution, actual built-in discovery, source search, inclusive ranges, bounded output, symlink escapes, and refusal of unknown tools. Exercise the real MCP client and compiled adapter in a child process from a different cwd.

### 2. Implement the read-only adapter

Reuse the installed SDK Server and STDIO transport. Read source and tool definitions directly, without importing the harness loop or executing its tools. Add the `mcp:start` package script and a documented local configuration. Preserve the six-module source boundary.

### 3. Verify the complete surface

Run the focused tests, server build, parent harness suite and import checks. Probe MCP initialization, source reads and a search request through STDIO from outside the repository; inspect the exact Git diff and generated artifacts.

## Constraints and boundaries

- Resolve the project root relative to this module, never to process.cwd().
- Exclude node_modules, .git, dist, dependency caches and binary files by default; inspect symlinks rather than following them out of the source root.
- Bound response content and search work. Preserve source line information in search results and explicitly report truncation.
- Read-only inspection only. Do not invoke the harness agent, provider, or jj mutation commands.
- Do not invent Claude Code slash-command catalogs for this project.
- The integration is available to clients only after they configure this server; an MCP configuration is not an agent permission grant.

## Review focus

| Condition | Expected behavior | Verification |
| --- | --- | --- |
| Client launches from another directory | The same jj-harness root is resolved; source outside that root is refused | Child process with cwd outside the repository |
| Source read or directory traversal crosses the root | Refusal and no escape through symlinks or path segments | Fixture and actual repository checks |
| Line selection or search limit is exceeded | Inclusive bounds and explicit truncation, with no silent complete-result claim | Offline adapter tests |
| Built-in tools are listed | Names and tiers reflect current source; mutating operations are clearly not executed | Compare real built-in declarations |
| MCP client initializes | Standard initialize, tool listing and read/search calls succeed over STDIO; stdout remains protocol-only | Real MCP client against compiled entrypoint |
| Upstream explorer is preserved | Existing Claude Code-specific files remain unchanged | Git diff review |

## Build and client configuration

Build the adapter once from the repository root:

```bash
npm --prefix mcp-server run build:jjh
```

This compiles `mcp-server/src/jjh-adapter.ts` to `mcp-server/dist/jjh-adapter.js`
using `mcp-server/tsconfig.jjh.json`. The adapter resolves the repository root
from its own module location, so the client's working directory does not matter.

Register it with any MCP client that speaks STDIO. For example, in Claude
Desktop (`claude_desktop_config.json`), Claude Code, or Cursor
(`mcp.json`):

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

Replace `/absolute/path/to/jj-harness` with the checkout's absolute path. No
environment variables or API keys are required; the server only reads local
files. It exposes six read-only tools: `read_source_file`, `search_source`,
`list_directory`, `list_tools`, `get_tool_source`, and
`get_repository_document`. Registering the server does not grant the agent
write or process permissions; those remain governed by the harness's own
permission policy when the agent runs.

To confirm the build and wiring locally:

```bash
npm --prefix mcp-server run build:jjh
node --test test/mcp-server.test.mjs
```

## Completion

Run focused adapter tests, TypeScript build, complete harness suite and import-boundary checks, plus a real STDIO MCP probe from outside the repository. Report the exact commands and outcomes. Retain changes locally; do not commit or push.
