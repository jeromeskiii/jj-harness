// Stdio MCP client: config validation, JSON-RPC 2.0 transport, tool registration, permission
// tiers, tool filters, approval previews, doctor health checks, and TUI/chat `/mcp`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeTempDir } from './tmp-helper.mjs';
import { Config, validateMcpServers } from '../src/runtime/config.mjs';
import { createMcpManager, encodeMcpContent, mcpToolName, normalizeMcpInputSchema, toolFilterMatches } from '../src/runtime/mcp-client.mjs';
import { checkMcp, runDoctor } from '../src/runtime/doctor.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { approvalPreview } from '../src/cli/approval-preview.mjs';
import { main } from '../src/cli/main.mjs';
import { runTui } from '../src/cli/tui.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_SERVER = join(HERE, 'fixtures', 'mcp-fake-server.mjs');
const NODE_BIN = process.execPath;

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const plain = (text) => String(text).replace(ANSI, '');

function fakeServerDef(extra = {}) {
  return {
    command: NODE_BIN,
    args: [FAKE_SERVER],
    ...extra,
  };
}

function captureIo(stdinLines = null) {
  const out = [];
  const err = [];
  let stdin = { isTTY: false };
  if (Array.isArray(stdinLines)) {
    const emitter = new EventEmitter();
    emitter.isTTY = false;
    emitter.setEncoding = () => emitter;
    emitter.resume = () => {
      queueMicrotask(() => {
        for (const line of stdinLines) emitter.emit('data', `${line}\n`);
        emitter.emit('end');
      });
    };
    emitter.pause = () => {};
    stdin = emitter;
  }
  return {
    io: {
      stdout: { write: (s) => out.push(String(s)) },
      stderr: { write: (s) => err.push(String(s)) },
      stdin,
    },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

class FakeTtyInput extends EventEmitter {
  constructor() {
    super();
    this.isTTY = true;
    this.raw = null;
  }
  setRawMode(value) {
    this.raw = value;
    return this;
  }
  setEncoding() {
    return this;
  }
  resume() {}
  pause() {}
  send(text) {
    this.emit('data', text);
  }
}

class FakeTtyOutput extends EventEmitter {
  constructor(columns = 110, rows = 28) {
    super();
    this.isTTY = true;
    this.columns = columns;
    this.rows = rows;
    this.chunks = [];
  }
  write(chunk) {
    this.chunks.push(String(chunk));
    return true;
  }
  text() {
    return plain(this.chunks.join(''));
  }
}

async function waitFor(predicate, label, timeout = 5000) {
  const start = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// --- Pure helpers & config validation --------------------------------------------------------

test('mcp helpers: tool naming, schema normalization, content encoding, and filter matching', () => {
  assert.equal(mcpToolName('my-srv.1', 'get/item'), 'mcp__my-srv_1__get_item');
  assert.deepEqual(normalizeMcpInputSchema(null), { type: 'object', properties: {} });
  assert.deepEqual(normalizeMcpInputSchema({ properties: { a: { type: 'string' } } }), {
    type: 'object',
    properties: { a: { type: 'string' } },
  });

  assert.equal(
    encodeMcpContent([
      { type: 'text', text: 'hello' },
      { type: 'image', mimeType: 'image/png' },
      { type: 'resource', resource: { uri: 'file:///a', text: 'body' } },
    ]),
    'hello\n[image image/png]\nbody',
  );
  assert.equal(encodeMcpContent([], { count: 3 }), '{"count":3}');

  assert.equal(toolFilterMatches(['mcp'], 'mcp__fake__echo', 'fake'), true);
  assert.equal(toolFilterMatches(['mcp'], 'fs_read'), false);
  assert.equal(toolFilterMatches(['mcp__*'], 'mcp__fake__echo', 'fake'), true);
  assert.equal(toolFilterMatches(['mcp__fake'], 'mcp__fake__echo', 'fake'), true);
  assert.equal(toolFilterMatches(['mcp__fake__*'], 'mcp__fake__echo', 'fake'), true);
  assert.equal(toolFilterMatches(['mcp__other'], 'mcp__fake__echo', 'fake'), false);
  assert.equal(toolFilterMatches(['mcp__fake__echo'], 'mcp__fake__echo', 'fake'), true);
});

test('config: validateMcpServers, .jjh/mcp.json precedence, LLM key isolation, and CLI config set', async () => {
  const validated = validateMcpServers(
    JSON.stringify({
      fake: { command: 'node', args: ['srv.mjs'], env: { FOO: 'bar' }, cwd: '.', timeoutMs: 5000 },
      off: { disabled: true },
    }),
  );
  assert.equal(validated.fake.command, 'node');
  assert.deepEqual(validated.fake.args, ['srv.mjs']);
  assert.deepEqual(validated.fake.env, { FOO: 'bar' });
  assert.equal(validated.off.disabled, true);

  assert.throws(() => validateMcpServers('not-json'), /JSON object/);
  assert.throws(() => validateMcpServers([]), /must be an object/);
  assert.throws(() => validateMcpServers({ 'bad name': { command: 'node' } }), /may only contain/);
  assert.throws(() => validateMcpServers({ s: { command: '' } }), /non-empty string/);
  assert.throws(() => validateMcpServers({ s: { command: 'node', args: [1] } }), /array of strings/);
  assert.throws(() => validateMcpServers({ s: { command: 'node', env: { A: 1 } } }), /object of string values/);
  assert.throws(() => validateMcpServers({ s: { command: 'node', timeoutMs: -1 } }), /positive number/);

  const ws = makeTempDir('jjh-mcp-cfg-');
  const cfgPath = join(ws, 'user-config.json');
  writeFileSync(
    cfgPath,
    JSON.stringify({
      mcpServers: {
        shared: { command: NODE_BIN, args: ['from-user.mjs'] },
        userOnly: { command: NODE_BIN, args: ['u.mjs'] },
      },
    }),
  );
  mkdirSync(join(ws, '.jjh'), { recursive: true });
  writeFileSync(
    join(ws, '.jjh', 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        shared: { command: NODE_BIN, args: ['from-workspace.mjs'] },
        wsOnly: { command: NODE_BIN, args: ['w.mjs'] },
      },
    }),
  );

  const loaded = Config.load({
    workspaceRoot: ws,
    configPath: cfgPath,
    trustProject: true,
    env: {
      PATH: process.env.PATH,
      OPENAI_API_KEY: 'sk-should-not-leak',
      VENICE_API_KEY: 'venice-should-not-leak',
      ANTHROPIC_API_KEY: 'ant-should-not-leak',
      JJH_API_KEY: 'jjh-should-not-leak',
      CUSTOM_TOKEN: 'keep-me',
    },
  });
  assert.deepEqual(loaded.mcpServers.shared.args, ['from-workspace.mjs']);
  assert.deepEqual(loaded.mcpServers.userOnly.args, ['u.mjs']);
  assert.deepEqual(loaded.mcpServers.wsOnly.args, ['w.mjs']);
  assert.equal(loaded.mcpEnv.OPENAI_API_KEY, undefined);
  assert.equal(loaded.mcpEnv.VENICE_API_KEY, undefined);
  assert.equal(loaded.mcpEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(loaded.mcpEnv.JJH_API_KEY, undefined);
  assert.equal(loaded.mcpEnv.CUSTOM_TOKEN, 'keep-me');

  // CLI `config set / get / list` prints valid JSON for mcpServers (never `[object Object]`).
  const cliCfg = join(ws, 'cli-config.json');
  const setCap = captureIo();
  assert.equal(
    await main(['config', 'set', 'mcpServers', JSON.stringify({ fake: fakeServerDef() }), '--config', cliCfg], setCap.io),
    0,
  );
  assert.ok(!setCap.stdout().includes('[object Object]'));
  assert.match(setCap.stdout(), /"fake"/);

  const getCap = captureIo();
  assert.equal(await main(['config', 'get', 'mcpServers', '--config', cliCfg], getCap.io), 0);
  assert.equal(JSON.parse(getCap.stdout()).fake.command, NODE_BIN);
});

// --- Stdio transport & lifecycle -------------------------------------------------------------

test('mcp client: stdio handshake, paginated tools/list, tool calls, env, isError, timeout, abort, and crash', async () => {
  const ws = makeTempDir('jjh-mcp-stdio-');
  const manager = createMcpManager({
    workspaceRoot: ws,
    baseEnv: { PATH: process.env.PATH },
    servers: {
      fake: fakeServerDef({ env: { TEST_MCP_VAR: 'from-server-env' } }),
      skipped: { disabled: true, command: 'nonexistent-binary' },
    },
  });
  try {
    const info = await manager.inspect();
    assert.equal(info.length, 1);
    assert.equal(info[0].name, 'fake');
    assert.equal(info[0].ok, true);
    assert.equal(info[0].serverInfo.name, 'fake-mcp');
    assert.deepEqual(info[0].tools, ['echo', 'env', 'mutate', 'fail', 'slow', 'die']);

    const echoed = await manager.callTool('fake', 'echo', { message: 'hello world' });
    assert.equal(echoed.ok, true);
    assert.equal(echoed.content, 'echo:hello world');

    const envRes = await manager.callTool('fake', 'env', {});
    assert.equal(envRes.ok, true);
    assert.equal(envRes.content, 'from-server-env');

    const failed = await manager.callTool('fake', 'fail', {});
    assert.equal(failed.ok, false);
    assert.equal(failed.isError, true);
    assert.equal(failed.error.code, 'MCP_TOOL_ERROR');
    assert.equal(failed.content, 'boom');

    await assert.rejects(
      () => manager.callTool('fake', 'slow', {}, { timeoutMs: 80 }),
      { code: 'MCP_TIMEOUT' },
    );

    const ac = new AbortController();
    const slowPromise = manager.callTool('fake', 'slow', {}, { signal: ac.signal, timeoutMs: 5000 });
    setTimeout(() => ac.abort(), 40);
    await assert.rejects(() => slowPromise, { code: 'MCP_ABORTED' });

    await assert.rejects(() => manager.callTool('fake', 'die', {}), { code: 'MCP_SERVER_EXITED' });
  } finally {
    await manager.close();
  }
});

// --- Runtime integration, permission tiers, approval preview, replay validation --------------

test('runtime: exposes MCP tools with permission tiers, informed approval previews, redaction, and valid replay', async () => {
  const ws = makeTempDir('jjh-mcp-rt-');
  const sessionDir = makeTempDir('jjh-mcp-sess-');
  const secretValue = 'SECRET_TOKEN_XYZ987654';
  const prompts = [];
  const previews = [];

  const runtime = createRuntime({
    provider: 'mock',
    workspaceRoot: ws,
    sessionDir,
    configPath: 'none',
    autoVerify: false,
    secrets: [secretValue],
    mcpServers: {
      fake: fakeServerDef({ env: { TEST_MCP_VAR: secretValue } }),
    },
    approvalPrompt: async (req) => {
      prompts.push(req);
      previews.push(approvalPreview(req));
      if (req.tool === 'mcp__fake__fail') return 'allow_once';
      return req.args?.value === 'allow-me' ? 'allow_once' : 'deny';
    },
    script: [
      {
        toolCalls: [
          { id: 'c1', name: 'mcp__fake__echo', argsRaw: JSON.stringify({ message: 'ping' }) },
          { id: 'c2', name: 'mcp__fake__env', argsRaw: '{}' },
          { id: 'c3', name: 'mcp__fake__mutate', argsRaw: JSON.stringify({ value: 'block-me' }) },
          { id: 'c4', name: 'mcp__fake__mutate', argsRaw: JSON.stringify({ value: 'allow-me', argv: ['not-a-local-binary'] }) },
          { id: 'c5', name: 'mcp__fake__fail', argsRaw: '{}' },
        ],
      },
      { text: 'done with mcp' },
    ],
  });

  try {
    const res = await runtime.run({ text: 'test mcp tools' });
    assert.equal(res.ok, true);
    assert.equal(res.text, 'done with mcp');

    // Readonly tools (echo, env) auto-approve without prompting; process-tier tools (mutate, fail) prompt every call.
    assert.deepEqual(
      prompts.map((p) => p.tool),
      ['mcp__fake__mutate', 'mcp__fake__mutate', 'mcp__fake__fail'],
    );
    // Approval preview renders MCP args instead of an empty blind bar.
    assert.ok(previews[0].length > 0);
    assert.ok(previews[0].some((line) => line.text.includes('block-me')));

    const results = runtime.session.find('tool/result');
    assert.equal(results.length, 5);
    assert.equal(results[0].data.isError, false);
    assert.match(results[0].data.content, /echo:ping/);
    // Secret returned by MCP tool is redacted in the session log.
    assert.equal(results[1].data.isError, false);
    assert.ok(!results[1].data.content.includes(secretValue));
    assert.match(results[1].data.content, /REDACTED/);
    // Denied mutate call.
    assert.equal(results[2].data.denied, true);
    assert.equal(results[2].data.isError, true);
    // Allowed mutate call succeeded even with an `argv` arg (must not trigger local shell allowlist).
    assert.equal(results[3].data.denied, false);
    assert.equal(results[3].data.isError, false);
    assert.match(results[3].data.content, /mutated:allow-me/);
    // `fail` was allowed and returned an MCP isError result.
    assert.equal(results[4].data.denied, false);
    assert.equal(results[4].data.isError, true);
    assert.match(results[4].data.content, /boom/);

    const connected = runtime.session.find('mcp/connected');
    assert.equal(connected.length, 1);
    assert.equal(connected[0].data.servers[0].name, 'fake');
    assert.ok(connected[0].data.tools.includes('mcp__fake__echo'));

    const validation = validateReplay(runtime.session.entries());
    assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  } finally {
    await runtime.close();
  }
});

test('runtime + CLI: --allowed-tools, --disallowed-tools, and --require-tool support MCP tool patterns', async () => {
  const ws = makeTempDir('jjh-mcp-filter-');
  const sessionDir = makeTempDir('jjh-mcp-filter-sess-');
  mkdirSync(join(ws, '.jjh'), { recursive: true });
  writeFileSync(join(ws, '.jjh', 'mcp.json'), JSON.stringify({ mcpServers: { fake: fakeServerDef() } }));

  const scriptPath = join(ws, 'script.json');
  writeFileSync(
    scriptPath,
    JSON.stringify([
      { toolCalls: [{ id: 't1', name: 'mcp__fake__echo', argsRaw: JSON.stringify({ message: 'hi' }) }] },
      { text: 'ok' },
    ]),
  );

  // Allow only `mcp__fake__echo` and require it via CLI.
  const okCap = captureIo();
  const okCode = await main(
    [
      'run',
      'call echo',
      '--provider',
      'mock',
      '--script',
      scriptPath,
      '--workspace',
      ws,
      '--session-dir',
      sessionDir,
      '--config',
      'none',
      '--allowed-tools',
      'mcp__fake__echo',
      '--require-tool',
      'mcp__fake__echo',
      '--trust-project',
      '--output-format',
      'json',
    ],
    okCap.io,
  );
  assert.equal(okCode, 0, okCap.stderr());
  const payload = JSON.parse(okCap.stdout());
  assert.equal(payload.ok, true);
  assert.equal(payload.validationOk, true);
  assert.equal(payload.requiredChecks[0].status, 'passed');

  // Disallowing `mcp` blocks `--require-tool mcp__fake__echo` fail-closed with exit 2.
  const badCap = captureIo();
  const badCode = await main(
    [
      'run',
      'call echo',
      '--provider',
      'mock',
      '--script',
      scriptPath,
      '--workspace',
      ws,
      '--session-dir',
      sessionDir,
      '--config',
      'none',
      '--disallowed-tools',
      'mcp',
      '--require-tool',
      'mcp__fake__echo',
      '--trust-project',
    ],
    badCap.io,
  );
  assert.equal(badCode, 2);
  assert.match(badCap.stderr(), /excluded by --allowed-tools\/--disallowed-tools/);
});

// --- doctor + TUI /mcp + chat /mcp -----------------------------------------------------------

test('doctor: checkMcp skips when unconfigured, reports ok for live server, and fails on broken server', async () => {
  const ws = makeTempDir('jjh-mcp-doc-');
  const emptyCfg = Config.load({ workspaceRoot: ws, configPath: 'none', env: {}, lenientJjBin: true });
  assert.equal((await checkMcp(emptyCfg)).status, 'skip');

  const okCfg = Config.load({
    workspaceRoot: ws,
    configPath: 'none',
    env: { PATH: process.env.PATH },
    lenientJjBin: true,
    mcpServers: { fake: fakeServerDef() },
  });
  const okRes = await checkMcp(okCfg);
  assert.equal(okRes.status, 'ok');
  assert.match(okRes.detail, /fake: 6 tools/);

  const badCfg = Config.load({
    workspaceRoot: ws,
    configPath: 'none',
    env: { PATH: process.env.PATH },
    lenientJjBin: true,
    mcpServers: { broken: { command: '/nonexistent/jjh-mcp-binary' } },
  });
  const badRes = await checkMcp(badCfg);
  assert.equal(badRes.status, 'fail');
  assert.match(badRes.detail, /broken: FAILED/);

  const report = await runDoctor(okCfg, { run: () => ({ status: 0, stdout: 'jj 0.48.0\n', stderr: '' }) });
  const mcpCheck = report.checks.find((c) => c.name === 'mcp');
  assert.equal(mcpCheck?.status, 'ok');
});

test('tui and chat: /mcp lists connected servers and tools and closes cleanly on exit', async () => {
  const ws = makeTempDir('jjh-mcp-ui-');
  const sessionDir = makeTempDir('jjh-mcp-ui-sess-');
  mkdirSync(join(ws, '.jjh'), { recursive: true });
  writeFileSync(join(ws, '.jjh', 'mcp.json'), JSON.stringify({ mcpServers: { fake: fakeServerDef() } }));

  // TUI `/mcp`
  const stdin = new FakeTtyInput();
  const stdout = new FakeTtyOutput();
  const tuiDone = runTui({
    options: {
      provider: 'mock',
      workspaceRoot: ws,
      sessionDir,
      configPath: 'none',
      trustProject: true,
      autoVerify: false,
      script: [{ text: 'unused' }],
    },
    io: { stdin, stdout, stderr: stdout },
  });
  stdin.send('/mcp\r');
  await waitFor(() => stdout.text().includes('mcp fake: 6 tools'), 'TUI /mcp output');
  assert.match(stdout.text(), /echo, env, mutate/);
  stdin.send('/exit\r');
  assert.equal(await tuiDone, 0);

  // Chat REPL `/mcp`
  const chatCap = captureIo(['/mcp', '/exit']);
  const chatCode = await main(
    [
      'chat',
      '--provider',
      'mock',
      '--workspace',
      ws,
      '--session-dir',
      sessionDir,
      '--config',
      'none',
      '--trust-project',
    ],
    chatCap.io,
  );
  assert.equal(chatCode, 0, chatCap.stderr());
  assert.match(chatCap.stdout(), /mcp fake: 6 tools/);
});
