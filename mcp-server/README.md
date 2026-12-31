# jj-harness Explorer MCP

Read-only [Model Context Protocol](https://modelcontextprotocol.io/) servers for exploring this repository, published as `jj-harness-explorer-mcp` (`io.github.jeromeskiii/jj-harness-explorer`).

The package contains two servers:

| Server | Entry point | Transport | Purpose |
|--------|-------------|-----------|---------|
| **jj-harness STDIO adapter** (`main`, `bin`) | `dist/jjh-adapter.js` | STDIO | Explore the adjacent jj-harness checkout and its built-in tool declarations. |
| **Legacy source-tree explorer** | `dist/src/http.js`, `dist/src/index.js` | HTTP/SSE, STDIO | Generic explorer over a configured `src/` root (`tools/` and `commands/` layouts). |

Both servers only read files; neither executes the tools it describes.

## jj-harness STDIO adapter

The adapter resolves the repository root relative to its own location (`mcp-server/dist` → repo root) and imports `src/tools/builtin.mjs` to describe the real built-in tools.

### Tools

| Tool | Description |
|------|-------------|
| `list_tools` | List built-in tool declarations (`name`, `description`, `tier`, `mutates`, `parameters`) without executing them. |
| `get_tool_source` | Return one built-in tool's declaration and `execute` implementation as source text. |
| `read_source_file` | Read a file under `src/` with optional inclusive `startLine`/`endLine` bounds. |
| `search_source` | Bounded literal or regex search over `src/` (regex supports unquantified patterns only). |
| `list_directory` | List a repository directory without following directory symlinks. |
| `get_repository_document` | Read an explicit Markdown or JSON repository document. |

Paths are confined to the real repository root (symlink escapes and `..` traversal are refused); hidden paths and `node_modules`, `dist`, `.git`, `.jjh` are rejected.

### Build and run

```bash
cd mcp-server
npm ci
npm run build       # legacy explorer + HTTP/SSE app (tsc)
npm run build:jjh   # jj-harness STDIO adapter (tsc -p tsconfig.jjh.json)
node dist/jjh-adapter.js
```

From the repository root, CI builds the adapter with:

```bash
./mcp-server/node_modules/.bin/tsc -p mcp-server/tsconfig.jjh.json
```

### Client configuration

Use the absolute path to `mcp-server/dist/jjh-adapter.js`:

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

For VS Code (`.vscode/mcp.json`):

```json
{
  "servers": {
    "jj-harness-explorer": {
      "type": "stdio",
      "command": "node",
      "args": ["${workspaceFolder}/mcp-server/dist/jjh-adapter.js"]
    }
  }
}
```

## Legacy source-tree explorer

`src/server.ts` is the original generic source-tree explorer, shared by the STDIO (`dist/src/index.js`) and HTTP/SSE (`dist/src/http.js`) entrypoints. It serves `JJH_SRC_ROOT` (default: the repository `src/` directory, resolved from `dist/src/../../src`).

- **Tools:** `list_tools`, `list_commands`, `get_tool_source`, `get_command_source`, `read_source_file`, `search_source`, `list_directory`, `get_architecture`. Tool/command listings expect `tools/<name>/` and `commands/` entries under the source root.
- **Resources:** `jj-harness://architecture`, `jj-harness://tools`, `jj-harness://commands`, `jj-harness://source/{path}`.
- **Prompts:** `explain_tool`, `explain_command`, `architecture_overview`, `how_does_it_work`, `compare_tools`.

For jj-harness itself, prefer the STDIO adapter above: its `src/` is a flat Node module tree, not the `tools/<dir>` layout the legacy explorer lists.

### STDIO

```bash
npm start
# or with a custom source root:
JJH_SRC_ROOT=/path/to/src npm start
```

### HTTP + SSE

```bash
npm run start:http
# Streamable HTTP: POST/GET http://localhost:3000/mcp
# Legacy SSE:      GET http://localhost:3000/sse  (POST /messages)
# Health:          GET http://localhost:3000/health
```

Without `MCP_API_KEY` the HTTP server listens on loopback only. With a key it listens on all interfaces and requires `Authorization: Bearer <key>` on MCP endpoints (health stays open). The `/health` response reports the server name and package version from `mcp-server/package.json`.

Remote client configuration:

```json
{
  "mcpServers": {
    "jj-harness-explorer": {
      "url": "https://your-deployment.example/mcp",
      "headers": {
        "Authorization": "Bearer your-secret-key"
      }
    }
  }
}
```

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `JJH_SRC_ROOT` | repository `src/` (`../../src` from `dist/src/`) | Source root for the legacy explorer. |
| `PORT` | `3000` | HTTP server port (`dist/src/http.js`). |
| `MCP_API_KEY` | _(none)_ | Optional bearer token; enables non-loopback binding for the HTTP server. |

## Deployment

### Docker

```bash
# From the repository root
docker build -f mcp-server/Dockerfile -t jj-harness-explorer-mcp .
docker run -p 3000:3000 -e MCP_API_KEY=your-secret jj-harness-explorer-mcp
```

The image builds both the HTTP explorer and the jjh STDIO adapter on Node 24, prunes devDependencies for the runtime layer, and runs as the non-root `node` user (`CMD ["node", "dist/src/http.js"]`, port 3000).

### Railway

Connect the repository; Railway detects `mcp-server/Dockerfile`. Set `MCP_API_KEY` (and optionally `JJH_SRC_ROOT`); `PORT` is injected by Railway.

### Vercel

The `api/` folder exports the same Express app as a serverless handler. Set `MCP_API_KEY` and `JJH_SRC_ROOT` in the dashboard. Serverless functions are stateless, so use Railway/Docker for session-persistent Streamable HTTP.

## Tests

From the repository root (requires `mcp-server` dependencies and `mcp-server/dist/jjh-adapter.js` built):

```bash
node --test test/mcp-server.test.mjs
```

## Layout

```
mcp-server/
├── src/
│   ├── jjh-adapter.ts  — jj-harness STDIO adapter (main / bin)
│   ├── server.ts       — legacy source-tree explorer (transport-agnostic)
│   ├── index.ts        — STDIO entrypoint for the legacy explorer
│   └── http.ts         — HTTP + SSE entrypoint
├── api/
│   ├── index.ts        — Vercel serverless entry
│   └── vercelApp.ts    — Express app for Vercel
├── server.json         — MCP Registry manifest
├── Dockerfile          — production image (Node 24, non-root)
├── railway.json        — Railway deployment config
├── tsconfig.jjh.json   — build config for the STDIO adapter
└── package.json
```
