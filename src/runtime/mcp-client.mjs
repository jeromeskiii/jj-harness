// Zero-dependency stdio MCP client: JSON-RPC 2.0 over newline-delimited stdio.
// Connects to configured MCP servers, exposes their tools as `mcp__<server>__<tool>` in the
// harness tool registry, and closes child processes cleanly when the runtime ends.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function readVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MCP_DEFAULT_TIMEOUT_MS = 60000;
export const MCP_START_TIMEOUT_MS = 15000;

export class McpError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'McpError';
    this.code = code;
    this.details = details;
  }
}

export function normalizeMcpInputSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const out = { ...schema };
  if (!out.type) out.type = 'object';
  if (out.type === 'object' && (!out.properties || typeof out.properties !== 'object')) out.properties = {};
  return out;
}

export function mcpToolName(server, tool) {
  const clean = (value) => String(value).replace(/[^A-Za-z0-9_-]/g, '_');
  return `mcp__${clean(server)}__${clean(tool)}`;
}

// Matches exact tool names plus MCP-friendly patterns (`mcp`, `mcp__*`, `mcp__server`, `mcp__server__*`).
export function toolFilterMatches(filters, fullName, server = '') {
  if (!filters) return false;
  for (const raw of filters) {
    const pattern = String(raw);
    if (pattern === fullName) return true;
    if (pattern === 'mcp' && fullName.startsWith('mcp__')) return true;
    if (pattern.endsWith('*') && fullName.startsWith(pattern.slice(0, -1))) return true;
    if (pattern.startsWith('mcp__') && fullName.startsWith(`${pattern}__`)) return true;
    if (server && (pattern === `mcp__${server}` || pattern === `mcp__${server}__*`)) return true;
  }
  return false;
}

export function encodeMcpContent(content, structuredContent) {
  const parts = [];
  if (typeof content === 'string') parts.push(content);
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
      else if (item.type === 'image') parts.push(`[image ${item.mimeType ?? 'unknown'}]`);
      else if (item.type === 'audio') parts.push(`[audio ${item.mimeType ?? 'unknown'}]`);
      else if (item.type === 'resource') parts.push(item.resource?.text ?? `[resource ${item.resource?.uri ?? ''}]`);
      else if (item.type === 'resource_link') parts.push(`[resource ${item.uri ?? ''}]`);
      else parts.push(JSON.stringify(item));
    }
  }
  if (parts.length === 0 && structuredContent !== undefined) parts.push(JSON.stringify(structuredContent));
  return parts.join('\n');
}

class StdioMcpConnection {
  constructor(name, definition, { workspaceRoot, baseEnv = {}, spawnFn = spawn, version = readVersion() } = {}) {
    this.name = name;
    this.definition = definition;
    this.workspaceRoot = workspaceRoot;
    this.baseEnv = baseEnv;
    this.spawnFn = spawnFn;
    this.version = version;
    this.defaultTimeoutMs =
      Number.isFinite(definition.timeoutMs) && definition.timeoutMs > 0
        ? definition.timeoutMs
        : MCP_DEFAULT_TIMEOUT_MS;
    this.nextId = 0;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.child = null;
    this.closed = false;
    this.exited = false;
    this.exitInfo = null;
    this.tools = [];
    this.serverInfo = null;
    this.capabilities = null;
    this._exitWaiters = [];
    this._onProcessExit = () => {
      try {
        this.child?.kill('SIGKILL');
      } catch {
        /* best effort */
      }
    };
  }

  _env() {
    return { ...this.baseEnv, ...(this.definition.env ?? {}) };
  }

  _cwd() {
    return resolve(this.workspaceRoot ?? '.', this.definition.cwd ?? '.');
  }

  _stderrTail() {
    const tail = this.stderr.trim();
    return tail ? `: ${tail.slice(-300)}` : '';
  }

  _write(message) {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new McpError('MCP_WRITE_FAILED', `stdin for MCP server "${this.name}" is not writable`);
    }
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  _failPending(error) {
    for (const entry of [...this.pending.values()]) entry.reject(error);
  }

  _onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      if (Object.hasOwn(msg, 'error')) {
        entry.reject(new McpError('MCP_RPC_ERROR', msg.error?.message ?? 'MCP RPC error', msg.error));
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      // Server-initiated request: answer method-not-found so the server never hangs.
      try {
        this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      } catch {
        /* server is going away */
      }
    }
  }

  _onData(chunk) {
    this.buffer += chunk;
    for (;;) {
      const idx = this.buffer.indexOf('\n');
      if (idx === -1) break;
      const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.stderr = `${this.stderr}\n[stdout] ${line}`.slice(-4096);
        continue;
      }
      this._onMessage(msg);
    }
  }

  async start() {
    const args = Array.isArray(this.definition.args) ? this.definition.args : [];
    let child;
    try {
      child = this.spawnFn(this.definition.command, args, {
        cwd: this._cwd(),
        env: this._env(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      throw new McpError('MCP_SERVER_SPAWN_FAILED', `could not spawn ${this.definition.command}: ${err.message}`);
    }
    this.child = child;
    process.once('exit', this._onProcessExit);
    child.stdin?.on('error', () => {
      /* broken pipe during crash/shutdown is surfaced via child exit/error */
    });
    child.on('error', (err) => {
      this._failPending(new McpError('MCP_SERVER_ERROR', `${this.definition.command}: ${err.message}`));
    });
    child.on('exit', (code, signal) => {
      this.exited = true;
      this.exitInfo = { code, signal };
      this._failPending(
        new McpError('MCP_SERVER_EXITED', `MCP server "${this.name}" exited (${signal ?? `code ${code}`})${this._stderrTail()}`),
      );
      for (const waiter of this._exitWaiters.splice(0)) waiter();
    });
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => this._onData(String(chunk)));
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-4096);
    });

    const init = await this.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'jjh', version: this.version },
      },
      { timeoutMs: MCP_START_TIMEOUT_MS },
    );
    this.serverInfo = init?.serverInfo ?? null;
    this.capabilities = init?.capabilities ?? null;
    this.notify('notifications/initialized', {});
    this.tools = await this.listTools();
  }

  notify(method, params) {
    if (this.closed || this.exited) return;
    try {
      this._write({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
    } catch {
      /* best effort */
    }
  }

  request(method, params = {}, { timeoutMs = this.defaultTimeoutMs, signal } = {}) {
    if (this.closed) return Promise.reject(new McpError('MCP_CLOSED', `MCP server "${this.name}" is closed`));
    if (this.exited) {
      return Promise.reject(new McpError('MCP_SERVER_EXITED', `MCP server "${this.name}" exited${this._stderrTail()}`));
    }
    if (signal?.aborted) return Promise.reject(new McpError('MCP_ABORTED', `${method} aborted`));
    const id = ++this.nextId;
    return new Promise((resolveReq, rejectReq) => {
      let settled = false;
      const onAbort = () => {
        finish(rejectReq, new McpError('MCP_ABORTED', `${method} aborted`));
        this.notify('notifications/cancelled', { requestId: id, reason: 'aborted' });
      };
      const timer = setTimeout(() => {
        finish(rejectReq, new McpError('MCP_TIMEOUT', `MCP ${method} timed out after ${timeoutMs}ms on server "${this.name}"`));
        this.notify('notifications/cancelled', { requestId: id, reason: 'timeout' });
      }, timeoutMs);
      timer.unref?.();
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        this.pending.delete(id);
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => finish(resolveReq, value),
        reject: (error) => finish(rejectReq, error),
      });
      try {
        this._write({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        finish(rejectReq, err instanceof McpError ? err : new McpError('MCP_WRITE_FAILED', err?.message ?? String(err)));
      }
    });
  }

  async listTools() {
    const tools = [];
    let cursor;
    for (let page = 0; page < 20; page++) {
      const res = await this.request('tools/list', cursor ? { cursor } : {}, { timeoutMs: MCP_START_TIMEOUT_MS });
      if (Array.isArray(res?.tools)) {
        for (const tool of res.tools) {
          if (tool && typeof tool.name === 'string' && tool.name) tools.push(tool);
        }
      }
      cursor = res?.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  async callTool(tool, args = {}, { signal, timeoutMs } = {}) {
    const res = await this.request(
      'tools/call',
      { name: tool, arguments: args ?? {} },
      { signal, timeoutMs: timeoutMs ?? this.defaultTimeoutMs },
    );
    const content = encodeMcpContent(res?.content, res?.structuredContent);
    if (res?.isError) {
      return {
        ok: false,
        isError: true,
        server: this.name,
        tool,
        content,
        error: { code: 'MCP_TOOL_ERROR', message: content || `MCP tool ${tool} returned an error` },
      };
    }
    return {
      ok: true,
      isError: false,
      server: this.name,
      tool,
      content,
      ...(res?.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
    };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    process.removeListener('exit', this._onProcessExit);
    this._failPending(new McpError('MCP_CLOSED', `MCP server "${this.name}" closed`));
    const child = this.child;
    if (!child || this.exited) return;
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    await new Promise((resolveClose) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolveClose();
      };
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        finish();
      }, 400);
      timer.unref?.();
      this._exitWaiters.push(finish);
      if (this.exited) finish();
    });
  }
}

export function createMcpManager({ servers = {}, workspaceRoot = '.', baseEnv = {}, spawnFn = spawn, version } = {}) {
  const definitions = Object.entries(servers).filter(
    ([, definition]) => definition && typeof definition === 'object' && !definition.disabled,
  );
  const connections = new Map();
  let connectPromise = null;
  let connectResults = null;
  let registeredTools = null;
  let closed = false;

  function connectAll() {
    if (connectPromise) return connectPromise;
    connectPromise = (async () => {
      const results = await Promise.all(
        definitions.map(async ([name, definition]) => {
          const connection = new StdioMcpConnection(name, definition, { workspaceRoot, baseEnv, spawnFn, version });
          connections.set(name, connection);
          try {
            await connection.start();
            return { name, ok: true, tools: connection.tools, serverInfo: connection.serverInfo, connection };
          } catch (err) {
            await connection.close().catch(() => {});
            connections.delete(name);
            return {
              name,
              ok: false,
              tools: [],
              error: err instanceof McpError ? err : new McpError('MCP_SERVER_START_FAILED', err?.message ?? String(err)),
            };
          }
        }),
      );
      results.sort((a, b) => a.name.localeCompare(b.name));
      connectResults = results;
      return results;
    })();
    return connectPromise;
  }

  async function ensureConnected() {
    const results = await connectAll();
    const failed = results.filter((r) => !r.ok);
    if (failed.length) {
      throw new McpError(
        'MCP_SERVER_FAILED',
        `MCP server${failed.length === 1 ? '' : 's'} failed: ${failed.map((f) => `${f.name}: ${f.error.message}`).join('; ')}`,
      );
    }
    return results;
  }

  async function inspect() {
    const results = await connectAll();
    return results.map((r) => ({
      name: r.name,
      ok: r.ok,
      serverInfo: r.serverInfo ?? null,
      toolCount: r.tools.length,
      tools: r.ok ? r.tools.map((t) => t.name) : [],
      error: r.ok ? null : r.error.message,
    }));
  }

  function summary() {
    if (!connectResults) return [];
    return connectResults.map((r) => ({
      name: r.name,
      ok: r.ok,
      tools: r.ok ? r.tools.map((t) => t.name) : [],
      ...(r.ok ? {} : { error: r.error.message }),
    }));
  }

  async function registerTools(registry, { allowed = null, disallowed = null } = {}) {
    if (registeredTools) return registeredTools;
    const results = await ensureConnected();
    const allowList = allowed ? [...allowed] : null;
    const denyList = disallowed ? [...disallowed] : null;
    const entries = [];
    for (const result of results) {
      for (const tool of result.tools) entries.push({ server: result.name, def: tool });
    }
    entries.sort((a, b) => `${a.server}\0${a.def.name}`.localeCompare(`${b.server}\0${b.def.name}`));
    const used = new Set();
    const added = [];
    for (const { server, def } of entries) {
      const sanitizedServer = String(server).replace(/[^A-Za-z0-9_-]/g, '_');
      const base = mcpToolName(server, def.name);
      let full = base;
      let suffix = 1;
      while (used.has(full) || registry.getDef(full)) full = `${base}_${++suffix}`;
      used.add(full);
      if (allowList && !toolFilterMatches(allowList, full, sanitizedServer)) continue;
      if (denyList && toolFilterMatches(denyList, full, sanitizedServer)) continue;
      const tier = def.annotations?.readOnlyHint === true ? 'readonly' : 'process';
      const tool = {
        name: full,
        description: `[MCP ${server}] ${def.description ?? def.title ?? def.name}`,
        parameters: normalizeMcpInputSchema(def.inputSchema),
        tier,
        mcp: { server, tool: def.name },
        async execute(args, ctx = {}) {
          const connection = connections.get(server);
          if (!connection) {
            throw new McpError('MCP_SERVER_UNAVAILABLE', `MCP server "${server}" is not connected`);
          }
          return connection.callTool(def.name, args, { signal: ctx.signal });
        },
        renderUi(result) {
          if (result?.isError) return { summary: `mcp ${server}/${def.name} failed` };
          const first = String(result?.content ?? '').split('\n')[0].slice(0, 80);
          return { summary: first ? `mcp ${server}/${def.name}: ${first}` : `mcp ${server}/${def.name} ok` };
        },
      };
      registry.addTool(tool);
      added.push(full);
    }
    registeredTools = added;
    return added;
  }

  async function callTool(server, tool, args = {}, options = {}) {
    await ensureConnected();
    const connection = connections.get(server);
    if (!connection) throw new McpError('MCP_SERVER_UNAVAILABLE', `MCP server "${server}" is not connected`);
    return connection.callTool(tool, args, options);
  }

  async function close() {
    if (closed) return;
    closed = true;
    if (connectPromise) {
      try {
        await connectPromise;
      } catch {
        /* connectAll captures per-server failures */
      }
    }
    await Promise.all([...connections.values()].map((connection) => connection.close().catch(() => {})));
    connections.clear();
  }

  return {
    definitions,
    connect: connectAll,
    ensureConnected,
    inspect,
    summary,
    registerTools,
    callTool,
    close,
  };
}
