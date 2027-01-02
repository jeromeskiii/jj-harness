# jj-harness MCP integration

`mcp-server/` contains one maintained surface: a read-only STDIO adapter for inspecting the local `jj-harness` source and built-in tool declarations. The former generic source-tree explorer, HTTP/SSE server, Vercel entrypoint, and deployment manifests were retired because they described a different source layout and duplicated the adapter's purpose.

## Build

```bash
npm --prefix mcp-server ci
npm --prefix mcp-server run build:jjh
```

The compiled entrypoint is `mcp-server/dist/jjh-adapter.js`. It resolves the repository root from its own module location rather than the client's working directory.

## Client configuration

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

The adapter exposes exactly six read-only tools: `read_source_file`, `search_source`, `list_directory`, `list_tools`, `get_tool_source`, and `get_repository_document`. It never executes harness tools, providers, shell commands, or Jujutsu mutations.

## Verification

```bash
npm --prefix mcp-server run build:jjh
node --test test/mcp-server.test.mjs
```

The contract tests launch the real MCP client and adapter over STDIO from outside the checkout, exercise path and size limits, and verify that the filesystem remains unchanged.
