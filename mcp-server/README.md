# jj-harness Explorer MCP

This package is the read-only STDIO MCP adapter for exploring a local `jj-harness` checkout. It is published as `jj-harness-explorer-mcp` (`io.github.jeromeskiii/jj-harness-explorer`). The former generic source-tree explorer and its HTTP/SSE deployment surfaces have been retired.

## Tools

| Tool | Description |
|------|-------------|
| `list_tools` | List the actual built-in tool declarations without executing them. |
| `get_tool_source` | Return one built-in tool's declaration and implementation source. |
| `read_source_file` | Read a bounded UTF-8 file under `src/`. |
| `search_source` | Search `src/` with bounded literal or unquantified-regex matching. |
| `list_directory` | List a repository directory without following symlinks outside the root. |
| `get_repository_document` | Read an explicitly requested Markdown or JSON repository document. |

All tools are read-only. The adapter never invokes the harness runtime, providers, process tools, or Jujutsu mutations. Paths are confined to the real repository root; hidden paths and dependency/build directories are refused.

## Build and run

```bash
cd mcp-server
npm ci
npm run build:jjh
node dist/jjh-adapter.js
```

The adapter resolves the repository root relative to its own module URL, so the MCP client may launch it from any working directory.

## Client configuration

```json
{
  "mcpServers": {
    "jj-harness-explorer": {
      "command": "node",
      "args": ["/absolute/path/to/jj-harness/mcp-server/dist/jjh-adapter.js"]
    }
  }
}
```

No environment variables or API keys are required. Registering this server grants source inspection only; harness write and process permissions remain governed by the harness runtime.

## Tests

From the repository root, after building the adapter:

```bash
npm --prefix mcp-server run build:jjh
node --test test/mcp-server.test.mjs
```

The tests use the real MCP client over STDIO, launch the adapter from outside the repository, verify path containment and bounded reads/searches, and assert that the filesystem remains unchanged.
