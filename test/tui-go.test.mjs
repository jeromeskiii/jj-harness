// Go Bubble Tea TUI bridge tests: drive the built binary through `jjh tui --tui-engine go`
// on fake TTY streams (pipes), plus bridge-level error handling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeTempDir } from './tmp-helper.mjs';
import { main } from '../src/cli/main.mjs';
import { bundledTuiBinaryName, goTuiAvailable, goTuiBinaryPath } from '../src/cli/tui-go.mjs';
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
