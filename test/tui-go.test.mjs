// Go Bubble Tea TUI bridge tests: drive the built binary through `jjh tui --tui-engine go`
// on fake TTY streams (pipes), plus bridge-level error handling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeTempDir } from './tmp-helper.mjs';
import { main } from '../src/cli/main.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import {
  bundledTuiBinaryName,
  goTuiAvailable,
  goTuiBinaryPath,
  MAX_SNAPSHOT_ARGS,
  MAX_SNAPSHOT_BLOCKS,
  MAX_SNAPSHOT_DRAFT,
  MAX_SNAPSHOT_DRAFT_TOOLS,
  MAX_SNAPSHOT_TEXT,
  RESTORE_TERMINAL_SEQ,
  runGoTui,
  tokensMatch,
  viewSnapshot,
} from '../src/cli/tui-go.mjs';
import { validateReplay } from '../src/session/derive.mjs';

const HAS_GO_TUI = goTuiAvailable();
const SKIP = HAS_GO_TUI ? false : `Go TUI binary not built (${goTuiBinaryPath()}); run npm run tui:build`;

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const plain = (text) => String(text).replace(ANSI, '');

class FakeInput extends EventEmitter {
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

  resume() {
    this.resumed = true;
  }

  pause() {
    this.paused = true;
  }

  send(text) {
    this.emit('data', text);
  }
}

class FakeOutput extends EventEmitter {
  constructor(columns = 110, rows = 30) {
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

// If a test throws before awaiting `running`, trigger the bridge's SIGTERM path so the child cannot outlive the run.
async function settleChild(running, proc) {
  let done = false;
  running.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (done) return;
  proc.emit('SIGTERM');
  try {
    await Promise.race([running, new Promise((resolve) => setTimeout(resolve, 3000))]);
  } catch {
    /* the test failure is already reported */
  }
}

test('jjh tui --tui-engine go: runs mock turns on a fake TTY, streams text, seals on Ctrl+C', { skip: SKIP }, async () => {
  const ws = makeTempDir('jjh-tui-go-');
  const session = join(ws, 'tui.jsonl');
  const script = join(ws, 'script.json');
  writeFileSync(
    script,
    JSON.stringify([
      { kind: 'stream', text: 'hello tui' },
      { kind: 'stream', text: 'second reply' },
    ]),
  );
  const input = new FakeInput();
  const output = new FakeOutput(110, 30);
  const proc = new EventEmitter();
  const stderr = [];
  const running = main(
    ['tui', '--tui-engine', 'go', '--provider', 'mock', '--script', script, '--workspace', ws, '--session', session],
    { stdin: input, stdout: output, stderr: { write: (s) => stderr.push(s) }, process: proc },
  );
  try {
    await waitFor(() => /jjh \d+\.\d+/.test(output.text()) && output.text().includes('/help'), 'first frame');
    assert.equal(input.raw, true, 'raw mode is enabled');
    assert.match(output.text(), /jjh \d+\.\d+/);
    assert.match(output.text(), /\/help/);

    input.send('hi there\r');
    await waitFor(() => output.text().includes('hello tui'), 'first reply');

    input.send('/help\r');
    await waitFor(() => output.text().includes('commands: /help'), '/help output');

    input.send('again\r');
    await waitFor(() => output.text().includes('second reply'), 'second reply');

    input.send('\x03');
    const code = await running;
    assert.equal(code, 0, stderr.join(''));
    assert.equal(input.raw, false, 'raw mode restored');
    assert.ok(output.chunks.join('').includes('\x1b[?1049h'), 'alt screen entered');
    assert.ok(output.chunks.join('').includes('\x1b[?1049l'), 'alt screen left');
    assert.match(output.text(), /validation OK/);

    const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(entries.filter((e) => e.type === 'user/input').length, 2);
    assert.equal(entries.at(-1).type, 'session/seal');
    assert.equal(validateReplay(entries).ok, true);
  } finally {
    await settleChild(running, proc);
  }
});

test('jjh tui --tui-engine go: approval prompt gates a write, y approves, and the turn finishes', { skip: SKIP }, async () => {
  const ws = makeTempDir('jjh-tui-go-approve-');
  const session = join(ws, 'tui.jsonl');
  const script = join(ws, 'script.json');
  writeFileSync(
    script,
    JSON.stringify([
      {
        kind: 'stream',
        toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'a.txt', content: 'from go tui\n' }) }],
      },
      { kind: 'stream', text: 'wrote it' },
    ]),
  );
  const input = new FakeInput();
  const output = new FakeOutput(110, 30);
  const proc = new EventEmitter();
  const running = main(
    ['tui', '--tui-engine', 'go', '--provider', 'mock', '--script', script, '--workspace', ws, '--session', session],
    { stdin: input, stdout: output, stderr: { write() {} }, process: proc },
  );
  try {
    await waitFor(() => output.text().includes('/help'), 'first frame');
    input.send('write a file\r');
    await waitFor(() => output.text().includes('approve write a.txt'), 'approval prompt');
    assert.equal(existsSync(join(ws, 'a.txt')), false, 'write waits for approval');

    input.send('y');
    await waitFor(() => output.text().includes('wrote it'), 'turn completion');
    assert.equal(readFileSync(join(ws, 'a.txt'), 'utf8'), 'from go tui\n');
    assert.match(output.text(), /✓ fs_write/);

    input.send('/exit\r');
    assert.equal(await running, 0);
    const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(validateReplay(entries).ok, true);
  } finally {
    await settleChild(running, proc);
  }
});

test('jjh tui --tui-engine go: Ctrl+C during approval denies and aborts, resize redraws', { skip: SKIP }, async () => {
  const ws = makeTempDir('jjh-tui-go-ctrlc-');
  const session = join(ws, 'tui.jsonl');
  const script = join(ws, 'script.json');
  writeFileSync(
    script,
    JSON.stringify([
      {
        kind: 'stream',
        toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'blocked.txt', content: 'no\n' }) }],
      },
    ]),
  );
  const input = new FakeInput();
  const output = new FakeOutput(90, 16);
  const proc = new EventEmitter();
  const running = main(
    ['tui', '--tui-engine', 'go', '--provider', 'mock', '--script', script, '--workspace', ws, '--session', session, '--no-seal'],
    { stdin: input, stdout: output, stderr: { write() {} }, process: proc },
  );
  try {
    await waitFor(() => output.text().includes('/help'), 'first frame');

    const beforeResize = output.chunks.length;
    output.columns = 70;
    output.rows = 12;
    output.emit('resize');
    await waitFor(() => output.chunks.length > beforeResize, 'resize redraw');

    input.send('write blocked\r');
    await waitFor(() => output.text().includes('approve write blocked.txt'), 'approval prompt');
    const beforeAbort = output.chunks.length;
    input.send('\x03');
    await waitFor(
      () => plain(output.chunks.slice(beforeAbort).join('')).includes('ready'),
      'return to ready after Ctrl+C abort',
    );
    assert.equal(existsSync(join(ws, 'blocked.txt')), false, 'write was denied on Ctrl+C');

    input.send('\x04');
    assert.equal(await running, 0);

    const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.notEqual(entries.at(-1).type, 'session/seal');
  } finally {
    await settleChild(running, proc);
  }
});

test('tui-go: bundled binary names map Node platform/arch to Go targets', () => {
  assert.equal(bundledTuiBinaryName('darwin', 'arm64'), 'jjh-tui-darwin-arm64');
  assert.equal(bundledTuiBinaryName('darwin', 'x64'), 'jjh-tui-darwin-amd64');
  assert.equal(bundledTuiBinaryName('linux', 'x64'), 'jjh-tui-linux-amd64');
  assert.equal(bundledTuiBinaryName('linux', 'arm64'), 'jjh-tui-linux-arm64');
  assert.equal(bundledTuiBinaryName('win32', 'x64'), 'jjh-tui-windows-amd64.exe');
  assert.equal(bundledTuiBinaryName('win32', 'arm64'), 'jjh-tui-windows-arm64.exe');
  assert.equal(bundledTuiBinaryName('aix', 'x64'), null);
  assert.equal(bundledTuiBinaryName('darwin', 'ia32'), null);
});

test('jjh tui: rejects an unknown --tui-engine value with usage exit 2', async () => {
  const err = [];
  const io = {
    stdin: new FakeInput(),
    stdout: new FakeOutput(),
    stderr: { write: (s) => err.push(s) },
  };
  assert.equal(await main(['tui', '--provider', 'mock', '--tui-engine', 'rust'], io), 2);
  assert.match(err.join(''), /unknown --tui-engine/);
});

test('tui-go: viewSnapshot bounds blocks, text, draft, and draftTools', () => {
  const huge = 'x'.repeat(MAX_SNAPSHOT_TEXT + 500);
  const hugeArgs = 'a'.repeat(MAX_SNAPSHOT_ARGS + 500);
  const blocks = Array.from({ length: MAX_SNAPSHOT_BLOCKS + 25 }, (_, i) => ({
    role: 'assistant',
    text: i === MAX_SNAPSHOT_BLOCKS + 24 ? huge : `row-${i}`,
    summary: huge,
    detail: huge,
    argsRaw: hugeArgs,
  }));
  const draftTools = Array.from({ length: MAX_SNAPSHOT_DRAFT_TOOLS + 10 }, (_, i) => ({
    name: `t${i}`,
    argsRaw: hugeArgs,
  }));
  const snap = viewSnapshot({
    blocks,
    draft: 'd'.repeat(MAX_SNAPSHOT_DRAFT + 100),
    draftTools,
    running: true,
    turn: 1,
    step: 2,
    stopReason: null,
    usage: { input: 1, output: 2, cacheRead: 0 },
  });
  assert.equal(snap.blocks.length, MAX_SNAPSHOT_BLOCKS);
  assert.equal(snap.blocks[0].role, 'info');
  assert.match(snap.blocks[0].text, /26 earlier blocks omitted/);
  const last = snap.blocks.at(-1);
  assert.ok(last.text.length < huge.length && last.text.endsWith('chars]'));
  assert.ok(last.summary.length < huge.length && last.summary.endsWith('chars]'));
  assert.ok(last.detail.length < huge.length && last.detail.endsWith('chars]'));
  assert.ok(last.argsRaw.length < hugeArgs.length && last.argsRaw.endsWith('chars]'));
  assert.ok(snap.draft.length < MAX_SNAPSHOT_DRAFT + 100 && snap.draft.endsWith('chars]'));
  assert.equal(snap.draftTools.length, MAX_SNAPSHOT_DRAFT_TOOLS);
  assert.equal(snap.draftTools.at(-1).name, `t${MAX_SNAPSHOT_DRAFT_TOOLS + 9}`);
  assert.ok(snap.draftTools.at(-1).argsRaw.endsWith('chars]'));
});

test('tui-go: tokensMatch checks exact UTF-8 equality and rejects wrong types/lengths', () => {
  assert.equal(tokensMatch('abc123', 'abc123'), true);
  assert.equal(tokensMatch('abc123', 'abc124'), false);
  assert.equal(tokensMatch('abc123', 'abc12'), false);
  assert.equal(tokensMatch('abc123', null), false);
  assert.equal(tokensMatch('abc123', 123), false);
});

test('tui-go: rejects cleanly when Go binary exits before handshake', async () => {
  const ws = makeTempDir('jjh-tui-go-startup-fail-');
  const fakeChild = Object.assign(new EventEmitter(), {
    stdio: [new EventEmitter(), new EventEmitter(), new EventEmitter()],
    kill() {},
  });
  const spawn = () => {
    setImmediate(() => {
      fakeChild.emit('spawn');
      setImmediate(() => fakeChild.emit('close', 2, null));
    });
    return fakeChild;
  };
  await assert.rejects(
    runGoTui({
      options: { provider: 'mock', workspaceRoot: ws, sessionPath: join(ws, 'fail.jsonl') },
      io: { stdin: new FakeInput(), stdout: new FakeOutput(), stderr: { write() {} }, process: new EventEmitter() },
      binary: '/nonexistent/jjh-tui',
      spawn,
    }),
    /exited before protocol handshake \(code=2/,
  );
});

test('tui-go: shutdown during active turn waits before sealing', { skip: SKIP }, async () => {
  const ws = makeTempDir('jjh-tui-go-shutdown-race-');
  const sessionPath = join(ws, 'race.jsonl');
  const baseRuntime = createRuntime({ provider: 'mock', workspaceRoot: ws, sessionPath });
  let releaseRun;
  let runAborted = false;
  let postAbortAppended = false;
  const runGate = new Promise((resolve) => {
    releaseRun = resolve;
  });
  const runtime = {
    session: baseRuntime.session,
    async run({ signal }) {
      signal.addEventListener('abort', () => {
        runAborted = true;
      });
      await runGate;
      baseRuntime.session.append('turn/end', { turn: 1, step: 0, stopReason: 'aborted' });
      postAbortAppended = true;
      return { ok: false, stopReason: 'aborted' };
    },
  };
  const input = new FakeInput();
  const output = new FakeOutput(110, 30);
  const proc = new EventEmitter();
  const running = runGoTui({
    options: { provider: 'mock', workspaceRoot: ws, sessionPath },
    io: { stdin: input, stdout: output, stderr: { write() {} }, process: proc },
    runtime,
  });
  try {
    await waitFor(() => output.chunks.length > 0, 'first frame');
    input.send('long turn\r');
    await waitFor(() => output.text().includes('working'), 'turn started');

    proc.emit('SIGTERM');
    assert.equal(runAborted, true, 'SIGTERM aborts the in-flight run');
    assert.equal(baseRuntime.session.sealed, false, 'session must not seal while run is still draining');

    releaseRun();
    const code = await running;
    assert.equal(code, 143);
    assert.equal(postAbortAppended, true, 'in-flight run appended after SIGTERM without hitting sealed log');
    assert.equal(baseRuntime.session.sealed, true, 'session sealed after run settled');
    const events = baseRuntime.session.events;
    const turnEndIdx = events.findIndex((e) => e.type === 'turn/end');
    const sealIdx = events.findIndex((e) => e.type === 'session/seal');
    assert.ok(turnEndIdx >= 0 && sealIdx === events.length - 1 && turnEndIdx < sealIdx, 'turn/end must precede session/seal');
    assert.equal(validateReplay(baseRuntime.session.entries()).ok, true, 'validateReplay must pass');
    assert.equal(output.text().includes('session log is sealed'), false, 'must not report sealed-log error');
  } finally {
    releaseRun?.();
    await settleChild(running, proc);
  }
});

test(
  'jjh tui --tui-engine go: SIGTERM waits for active run before sealing',
  { skip: SKIP },
  async () => {
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });

    let requestSeen = () => {};
    const requestGate = new Promise((resolve) => {
      requestSeen = resolve;
    });

    const srv = createServer((req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: 'partial' }, finish_reason: null }],
        })}\n\n`,
      );
      requestSeen();
      gate.then(() => {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address();

    const ws = makeTempDir('jjh-tui-go-shutdown-race-');
    const session = join(ws, 'race.jsonl');
    const input = new FakeInput();
    const output = new FakeOutput(90, 20);
    const proc = new EventEmitter();
    const stderr = [];

    const runtime = createRuntime({
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      workspaceRoot: ws,
      sessionPath: session,
    });

    const running = runGoTui({
      options: { provider: 'openai', model: 'gpt-4o-mini' },
      opts: {},
      io: {
        stdin: input,
        stdout: output,
        stderr: { write: (s) => stderr.push(s) },
        process: proc,
      },
      runtime,
    });

    try {
      await waitFor(() => output.text().includes('/help'), 'first frame');
      input.send('hi\r');

      await Promise.race([
        requestGate,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('timed out waiting for LLM request')), 5000),
        ),
      ]);

      proc.emit('SIGTERM');
      release();

      const code = await running;
      assert.equal(code, 143);
      assert.doesNotMatch(stderr.join(''), /session log is sealed/);

      const entries = readFileSync(session, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));

      const turnEnd = entries.findIndex((e) => e.type === 'turn/end');
      const seal = entries.findIndex((e) => e.type === 'session/seal');

      assert.ok(turnEnd >= 0, 'turn/end must be recorded before sealing');
      assert.ok(seal > turnEnd, 'session/seal must come after turn/end');
      assert.equal(validateReplay(entries).ok, true);
    } finally {
      release();
      srv.close();
    }
  },
);

test('tui-go: restores terminal modes when Go child exits via SIGKILL', async () => {
  const ws = makeTempDir('jjh-tui-go-sigkill-');
  const sessionPath = join(ws, 'sigkill.jsonl');
  const fakeChild = Object.assign(new EventEmitter(), {
    stdio: [new EventEmitter(), new EventEmitter(), new EventEmitter()],
    kill() {},
  });
  let client = null;
  const spawn = (_binary, args, spawnOpts) => {
    const addrIdx = args.indexOf('--protocol-addr');
    const [host, port] = args[addrIdx + 1].split(':');
    const token = spawnOpts.env.JJH_PROTOCOL_TOKEN;
    setImmediate(() => {
      fakeChild.emit('spawn');
      client = netConnect(Number(port), host, () => {
        client.write(`${JSON.stringify({ type: 'hello', token })}\n`);
      });
      client.once('data', () => {
        client.destroy();
        fakeChild.emit('close', null, 'SIGKILL');
      });
      client.on('error', () => {});
    });
    return fakeChild;
  };
  const input = new FakeInput();
  const output = new FakeOutput(90, 20);
  const code = await runGoTui({
    options: { provider: 'mock', workspaceRoot: ws, sessionPath },
    io: { stdin: input, stdout: output, stderr: { write() {} }, process: new EventEmitter() },
    binary: '/fake/jjh-tui',
    spawn,
  });
  assert.equal(code, 1);
  assert.equal(input.raw, false, 'raw mode must be disabled after SIGKILL');
  const rawOut = output.chunks.join('');
  const restoreIdx = rawOut.indexOf(RESTORE_TERMINAL_SEQ);
  const footerIdx = rawOut.indexOf('jjh session ');
  assert.ok(restoreIdx >= 0, 'terminal restore sequence must be emitted on SIGKILL');
  assert.ok(footerIdx > restoreIdx, 'terminal must be restored before printing exit footer');
});
