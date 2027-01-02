// TUI tests: pure reducer/render/key parsing, plus an end-to-end run against a fake TTY and the mock provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';

import { makeTempDir } from './tmp-helper.mjs';
import { main } from '../src/cli/main.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import {
  applyDelta,
  approvalChoice,
  createKeyParser,
  createView,
  describeApproval,
  displayWidth,
  expandTabs,
  ingestEvent,
  parseKeys,
  renderBody,
  renderScreen,
  runTui,
  sanitizeTerminalText,
  truncate,
  wrapProse,
  wrapText,
} from '../src/cli/tui.mjs';

// Pin a UTF-8 locale so glyph assertions do not depend on the host OS: Windows CI has no
// WT_SESSION or TERM_PROGRAM, so detectUnicode would otherwise pick the ASCII glyph set.
const UNICODE_IO_ENV = { LANG: 'en_US.UTF-8' };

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

test('tui pure: wrap, truncate, parseKeys and approval keys', () => {
  assert.deepEqual(wrapText('abcdef', 4), ['abcd', 'ef']);
  assert.deepEqual(wrapText('a\n\nb', 10), ['a', '', 'b']);
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(truncate('abc', 4), 'abc');

  const keys = parseKeys('\x1b[A\x1b[5~\x03ab\r\x7f\x1b');
  assert.deepEqual(
    keys.map((k) => k.key),
    ['up', 'pageup', 'ctrl-c', 'text', 'enter', 'backspace', 'escape'],
  );
  assert.equal(keys[3].text, 'ab');

  const write = { tier: 'write', tool: 'fs_write', path: 'a.txt' };
  assert.match(describeApproval(write), /\[y\] once/);
  assert.match(describeApproval({ tier: 'process', tool: 'process_exec', argv: ['jj', 'status'] }), /jj status/);
  assert.equal(approvalChoice({ key: 'text', text: 'y' }, write), 'allow_once');
  assert.equal(approvalChoice({ key: 'text', text: 'a' }, write), 'allow_tool');
  assert.equal(approvalChoice({ key: 'text', text: 'p' }, write), 'allow_path');
  assert.equal(approvalChoice({ key: 'text', text: 'a' }, { tier: 'process' }), 'allow_once');
  assert.equal(approvalChoice({ key: 'text', text: 'p' }, { tier: 'process' }), undefined);
  assert.equal(approvalChoice({ key: 'text', text: 'n' }, write), 'deny');
  assert.equal(approvalChoice({ key: 'escape' }, write), 'deny');
});

test('tui reducer: events build transcript blocks and live deltas stay in the draft', () => {
  const view = createView();
  ingestEvent(view, { type: 'turn/begin', data: { turn: 1 } });
  ingestEvent(view, { type: 'user/input', data: { text: 'hello' } });
  ingestEvent(view, { type: 'step/begin', data: { step: 1 } });
  applyDelta(view, { type: 'text_delta', text: 'live ' });
  applyDelta(view, { type: 'text_delta', text: 'text' });
  applyDelta(view, { type: 'tool_call_delta', index: 0, id: 'c1', name: 'fs_write' });
  applyDelta(view, { type: 'tool_call_delta', index: 0, argsRawDelta: '{"path":"a"}' });
  assert.equal(view.draft, 'live text');
  assert.equal(view.draftTools[0].argsRaw, '{"path":"a"}');

  ingestEvent(view, {
    type: 'llm/stream',
    data: { assistant: { text: 'final answer', toolCalls: [] } },
  });
  assert.equal(view.draft, '');
  ingestEvent(view, { type: 'tool/call', data: { toolCallId: 'c1', name: 'fs_write', argsRaw: '{"path":"a.txt"}' } });
  ingestEvent(view, {
    type: 'tool/result',
    data: { toolCallId: 'c1', name: 'fs_write', isError: false, denied: false, ui: { summary: 'wrote a.txt (2 bytes)' }, meta: {} },
  });
  ingestEvent(view, { type: 'tool/call', data: { toolCallId: 'c2', name: 'process_exec', argsRaw: '{"argv":["jj","status"]}' } });
  ingestEvent(view, {
    type: 'tool/result',
    data: {
      toolCallId: 'c2',
      name: 'process_exec',
      isError: true,
      denied: false,
      content: '<tool_result tool="process_exec" call="c2" ok="false">\n{"ok":false,"exitCode":2,"error":{"message":"bad args"}}\n</tool_result>',
      meta: { command: { exitCode: 2, timedOut: false, aborted: false } },
      ui: { summary: 'jj status' },
    },
  });
  ingestEvent(view, { type: 'llm/retry', data: { attempt: 1, code: 'LLM_SERVER', delayMs: 120 } });
  ingestEvent(view, { type: 'cache/usage', data: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 } });
  ingestEvent(view, { type: 'turn/end', data: { turn: 1, steps: 2, reason: 'completed', error: null } });

  const roles = view.blocks.map((b) => b.role);
  assert.deepEqual(roles, ['user', 'assistant', 'tool', 'tool', 'info']);
  assert.equal(view.blocks[2].state, 'ok');
  assert.equal(view.blocks[2].summary, 'wrote a.txt (2 bytes)');
  assert.equal(view.blocks[3].state, 'failed');
  assert.equal(view.blocks[3].detail, 'bad args');
  assert.equal(view.usage.input, 10);
  assert.equal(view.usage.output, 5);

  const body = plain(renderBody(view, 80).join('\n'));
  assert.match(body, /❯ hello/);
  assert.match(body, /final answer/);
  assert.match(body, /✓ fs_write/);
  assert.match(body, /wrote a\.txt \(2 bytes\)/);
  assert.match(body, /✗ process_exec/);
  assert.match(body, /bad args/);
  assert.match(body, /retry #1/);
});

test('tui renderScreen: header, transcript, input cursor, approval bar and status fit the frame', () => {
  const view = createView();
  ingestEvent(view, { type: 'user/input', data: { text: 'hi' } });
  ingestEvent(view, { type: 'llm/stream', data: { assistant: { text: 'hello there' } } });
  const screen = renderScreen({
    view,
    width: 60,
    height: 14,
    input: { text: 'next', cursor: 2 },
    approval: { tier: 'write', tool: 'fs_write', path: 'a.txt' },
    providerLabel: 'mock',
    sessionLabel: 'ws · session abc',
  });
  assert.equal(screen.lines.length, 14);
  for (const line of screen.lines) assert.ok(plain(line).length <= 60, `line too wide: ${plain(line)}`);
  const screenText = plain(screen.lines.join('\n'));
  assert.match(screenText, /jjh \d/);
  assert.match(screenText, /mock/);
  assert.match(screenText, /hello there/);
  assert.match(screenText, /approve write a\.txt \(fs_write\)/);
  assert.match(screenText, /❯ next/);
  assert.match(screenText, /Approval/);
  assert.equal(screen.cursorRow, 13);
  assert.equal(screen.cursorCol, 5);
});

test('jjh tui: runs mock turns on a fake TTY, streams text, seals on Ctrl+C', async () => {
  const ws = makeTempDir('jjh-tui-');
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
  const stderr = [];
  const running = main(
    ['tui', '--provider', 'mock', '--script', script, '--workspace', ws, '--session', session],
    { stdin: input, stdout: output, stderr: { write: (s) => stderr.push(s) } },
  );

  await waitFor(() => output.chunks.length > 0, 'first frame');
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
});

test('jjh tui: approval prompt gates a write, y approves, and the turn finishes', async () => {
  const ws = makeTempDir('jjh-tui-approve-');
  const session = join(ws, 'tui.jsonl');
  const script = join(ws, 'script.json');
  writeFileSync(
    script,
    JSON.stringify([
      {
        kind: 'stream',
        toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'a.txt', content: 'from tui\n' }) }],
      },
      { kind: 'stream', text: 'wrote it' },
    ]),
  );
  const input = new FakeInput();
  const output = new FakeOutput(110, 30);
  const running = main(
    ['tui', '--provider', 'mock', '--script', script, '--workspace', ws, '--session', session],
    { env: UNICODE_IO_ENV, stdin: input, stdout: output, stderr: { write() {} } },
  );

  await waitFor(() => output.chunks.length > 0, 'first frame');
  input.send('write a file\r');
  await waitFor(() => output.text().includes('approve write a.txt'), 'approval prompt');
  assert.equal(existsSync(join(ws, 'a.txt')), false, 'write waits for approval');

  input.send('y');
  await waitFor(() => output.text().includes('wrote it'), 'turn completion');
  assert.equal(readFileSync(join(ws, 'a.txt'), 'utf8'), 'from tui\n');
  assert.match(output.text(), /✓ fs_write/);

  input.send('/exit\r');
  assert.equal(await running, 0);
  const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(validateReplay(entries).ok, true);
});

test('jjh tui: refuses non-TTY stdio and missing --provider with usage exit 2', async () => {
  const err = [];
  const io = {
    stdin: { isTTY: false },
    stdout: { isTTY: false, write() {} },
    stderr: { write: (s) => err.push(s) },
  };
  assert.equal(await main(['tui', '--provider', 'mock'], io), 2);
  assert.match(err.join(''), /interactive terminal/);

  const err2 = [];
  const errIo = {
    stdin: new FakeInput(),
    stdout: new FakeOutput(),
    stderr: { write: (s) => err2.push(s) },
  };
  const savedProvider = process.env.JJH_PROVIDER;
  delete process.env.JJH_PROVIDER;
  try {
    assert.equal(await main(['tui', '--config', 'none'], errIo), 2);
    assert.match(err2.join(''), /missing --provider/);
  } finally {
    if (savedProvider !== undefined) process.env.JJH_PROVIDER = savedProvider;
  }
});

test('tui reducer: llm/retry clears stale draft and turn/end deduplicates llm/error', () => {
  const view = createView();
  ingestEvent(view, { type: 'turn/begin', data: { turn: 1 } });
  ingestEvent(view, { type: 'step/begin', data: { step: 1 } });
  applyDelta(view, { type: 'text_delta', text: 'partial before drop' });
  ingestEvent(view, { type: 'llm/retry', data: { attempt: 1, code: 'LLM_STREAM_DROP', delayMs: 50 } });
  assert.equal(view.draft, '');
  assert.deepEqual(view.draftTools, []);

  ingestEvent(view, { type: 'llm/error', data: { code: 'LLM_RATE_LIMIT', message: 'rate limited (429)' } });
  ingestEvent(view, {
    type: 'turn/end',
    data: { turn: 1, reason: 'llm_error', error: { code: 'LLM_RATE_LIMIT', message: 'rate limited (429)' } },
  });
  const errors = view.blocks.filter((b) => b.role === 'error');
  assert.equal(errors.length, 1);
  assert.match(errors[0].text, /LLM_RATE_LIMIT/);
});

test('tui sanitizes ANSI/OSC/control sequences and restores terminal on SIGTERM', async () => {
  assert.equal(
    sanitizeTerminalText('ok\x1b[2J\x1b[31mred\x1b]0;title\x07\x1bP1;2\x1b\\done\r\nline2\x00'),
    'okreddone\nline2',
  );
  assert.equal(
    sanitizeTerminalText('a\nb\r\tc\x1b[1m', { singleLine: true }),
    'a b c',
  );

  const view = createView();
  view.running = true;
  view.draft = 'hi\x1b[2J\x1b]52;c;ZXZpbA==\x07!';
  ingestEvent(view, { type: 'llm/stream', data: { assistant: { text: 'safe\x1b[31m!\x1b]0;evil\x07' } } });
  ingestEvent(view, { type: 'tool/call', data: { toolCallId: 'c1', name: 'fs_write', argsRaw: '{"path":"x\x1b[2Jy"}' } });
  ingestEvent(view, {
    type: 'tool/result',
    data: {
      toolCallId: 'c1',
      name: 'fs_write',
      isError: true,
      denied: false,
      content: '<tool_result tool="fs_write" call="c1" ok="false">\n{"ok":false,"error":{"message":"boom\x1b[2J"}}\n</tool_result>',
      ui: { summary: 'sum\x1b[31m\nspoof' },
    },
  });
  const body = renderBody(view, 80).join('\n');
  assert.equal(body.includes('\x1b[2J'), false, 'CSI clear-screen must not leak from untrusted content');
  assert.equal(body.includes('\x1b]0;'), false, 'OSC sequence must not leak');
  assert.equal(body.includes('\x1b]52;'), false, 'OSC 52 clipboard sequence must not leak');
  assert.equal(plain(body).includes('spoof'), true);
  assert.equal(plain(body).includes('sum\nspoof'), false, 'tool summary must stay single-line');

  const approval = describeApproval({ tier: 'write', tool: 'fs_write', path: 'a.txt\x1b[2J\r[y] spoof' });
  assert.equal(approval.includes('\x1b'), false, 'approval bar must strip escapes');
  assert.equal(approval.includes('\r'), false, 'approval bar must stay single-line');

  const header = renderScreen({
    view,
    width: 80,
    height: 12,
    providerLabel: 'mock\x1b[2J',
    sessionLabel: 'ws\x1b]0;bad\x07',
  }).lines[0];
  assert.equal(header.includes('\x1b[2J'), false, 'header must strip escapes');
  assert.equal(header.includes('\x1b]0;'), false, 'header must strip OSC');

  // SIGTERM restores raw mode and exits the alternate screen cleanly.
  const ws = makeTempDir('jjh-tui-sigterm-');
  const input = new FakeInput();
  const output = new FakeOutput(80, 20);
  const proc = new EventEmitter();
  const running = runTui({
    options: { provider: 'mock', workspaceRoot: ws, sessionPath: join(ws, 'sigterm.jsonl') },
    io: { env: UNICODE_IO_ENV, stdin: input, stdout: output, process: proc },
  });
  await waitFor(() => output.chunks.length > 0, 'first frame');
  proc.emit('SIGTERM');
  const code = await running;
  assert.equal(code, 143);
  assert.equal(input.raw, false, 'raw mode restored on SIGTERM');
  assert.ok(output.chunks.join('').includes('\x1b[?1049l'), 'alt screen left on SIGTERM');
  assert.equal(proc.listenerCount('SIGTERM'), 0, 'SIGTERM listener removed on exit');
});

test('jjh tui: Ctrl+C during approval aborts cleanly, resize redraws, and PgUp clamps scroll', async () => {
  const ws = makeTempDir('jjh-tui-ctrlc-');
  const session = join(ws, 'tui.jsonl');
  const script = join(ws, 'script.json');
  const longText = Array.from({ length: 40 }, (_, i) => `row-${String(i + 1).padStart(2, '0')}`).join('\n');
  writeFileSync(
    script,
    JSON.stringify([
      { kind: 'stream', text: longText },
      {
        kind: 'stream',
        toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'blocked.txt', content: 'no\n' }) }],
      },
    ]),
  );
  const input = new FakeInput();
  const output = new FakeOutput(90, 16);
  const running = main(
    ['tui', '--provider', 'mock', '--script', script, '--workspace', ws, '--session', session, '--no-seal'],
    { stdin: input, stdout: output, stderr: { write() {} } },
  );

  await waitFor(() => output.chunks.length > 0, 'first frame');
  input.send('dump rows\r');
  await waitFor(() => output.text().includes('row-40'), 'long reply');

  // Press PgUp many times (past top), then one PgDn must scroll back down immediately.
  for (let i = 0; i < 8; i++) input.send('\x1b[5~');
  const topFrame = plain(output.chunks.at(-1));
  assert.match(topFrame, /row-01/);
  input.send('\x1b[6~');
  const downFrame = plain(output.chunks.at(-1));
  assert.notEqual(downFrame, topFrame, 'single PgDn should move off top without stuck overshoot');

  // Resize triggers a redraw at the new dimensions.
  const beforeResize = output.chunks.length;
  output.columns = 50;
  output.rows = 12;
  output.emit('resize');
  await waitFor(() => output.chunks.length > beforeResize, 'resize redraw');
  assert.ok(output.chunks.at(-1).includes('\x1b[12;1H'), 'resized frame draws 12 rows');

  // Trigger approval bar, then press Ctrl+C: should deny & abort instead of hanging.
  input.send('write blocked\r');
  await waitFor(() => output.text().includes('approve write blocked.txt'), 'approval prompt');
  input.send('\x03');
  await waitFor(() => plain(output.chunks.at(-1)).includes(' ready'), 'return to ready after Ctrl+C abort');
  assert.equal(existsSync(join(ws, 'blocked.txt')), false, 'write was denied on Ctrl+C');

  input.send('/exit\r');
  assert.equal(await running, 0);

  // --no-seal leaves the session resumable, and --resume rehydrates the transcript.
  const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.notEqual(entries.at(-1).type, 'session/seal');

  const input2 = new FakeInput();
  const output2 = new FakeOutput(90, 20);
  const resumed = main(
    ['tui', '--provider', 'mock', '--script', script, '--workspace', ws, '--resume', session],
    { stdin: input2, stdout: output2, stderr: { write() {} } },
  );
  await waitFor(() => output2.text().includes('row-40'), 'rehydrated transcript');
  input2.send('\x04');
  assert.equal(await resumed, 0);
});

test('wire onStreamDelta: streams OpenAI SSE deltas live before RetryingLlmAdapter finishes', async () => {
  let releaseSecondChunk;
  const secondGate = new Promise((resolve) => {
    releaseSecondChunk = resolve;
  });
  const srv = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'first ' }, finish_reason: null }] })}\n\n`);
    secondGate.then(() => {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'second' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const ws = makeTempDir('jjh-live-delta-');
  const seen = [];
  let sawFirstBeforeRelease = false;
  try {
    const rt = createRuntime({
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      workspaceRoot: ws,
      sessionPath: join(ws, 'live.jsonl'),
      onStreamDelta: (delta) => {
        if (delta.type === 'text_delta') {
          seen.push(delta.text);
          if (delta.text === 'first ') {
            sawFirstBeforeRelease = true;
            releaseSecondChunk();
          }
        }
      },
    });
    const result = await rt.run({ text: 'stream live' });
    assert.equal(result.ok, true);
    assert.equal(sawFirstBeforeRelease, true, 'first delta must reach onStreamDelta before stream closes');
    assert.deepEqual(seen, ['first ', 'second']);
  } finally {
    releaseSecondChunk();
    srv.close();
  }
});

test('tui shutdown waits for in-flight turn before sealing and never renders after finish', async () => {
  const ws = makeTempDir('jjh-tui-shutdown-race-');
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
  const output = new FakeOutput(80, 20);
  const proc = new EventEmitter();
  const running = runTui({
    options: { provider: 'mock', workspaceRoot: ws, sessionPath },
    io: { env: UNICODE_IO_ENV, stdin: input, stdout: output, process: proc },
    runtime,
  });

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

  const full = output.chunks.join('');
  const leaveIdx = full.lastIndexOf('\x1b[?1049l');
  assert.ok(leaveIdx >= 0, 'alt screen left on exit');
  assert.equal(full.slice(leaveIdx).includes('\x1b[H'), false, 'no frame rendered after leaveScreen');
});

test('tui Unicode and tab display width: expandTabs, wrap, truncate, and input cursor', () => {
  assert.equal(expandTabs('a\tb'), 'a   b');
  assert.equal(expandTabs('中文\tx'), '中文    x');
  assert.equal(displayWidth('中文'), 4);
  assert.equal(displayWidth('e\u0301'), 1);
  assert.equal(displayWidth('🎉'), 2);
  assert.equal(truncate('中文测试', 5), '中文…');
  assert.equal(truncate('中文测试', 6), '中文…');
  assert.deepEqual(wrapText('a\tb', 4), ['a   ', 'b']);
  assert.deepEqual(wrapText('中文测试', 4), ['中文', '测试']);
  assert.deepEqual(wrapText('ae\u0301b', 2), ['ae\u0301', 'b']);

  const view = createView();
  const screen = renderScreen({
    view,
    width: 30,
    height: 10,
    input: { text: '中文x', cursor: 2 },
    providerLabel: 'mock',
  });
  // '❯ ' is columns 1..2; '中文' is width 4 so cursor sits at column 7.
  assert.equal(screen.cursorCol, 7);
});

test('tui footer sanitizes escape sequences and newlines in session path', async () => {
  const ws = makeTempDir('jjh-tui-footer-');
  const base = createRuntime({ provider: 'mock', workspaceRoot: ws, sessionPath: join(ws, 's.jsonl') });
  const fakeSession = Object.create(base.session);
  Object.defineProperty(fakeSession, 'path', { value: join(ws, 'bad\x1b[2J\x1b]0;pwn\x07\npath.jsonl') });
  const input = new FakeInput();
  const output = new FakeOutput(80, 20);
  const proc = new EventEmitter();
  const running = runTui({
    options: { provider: 'mock', workspaceRoot: ws },
    io: { env: UNICODE_IO_ENV, stdin: input, stdout: output, process: proc },
    runtime: { session: fakeSession, run: base.run },
  });
  await waitFor(() => output.chunks.length > 0, 'first frame');
  proc.emit('SIGTERM');
  assert.equal(await running, 143);
  const full = output.chunks.join('');
  const afterLeave = full.slice(full.lastIndexOf('\x1b[?1049l'));
  assert.equal(afterLeave.includes('\x1b[2J'), false, 'footer must strip CSI');
  assert.equal(afterLeave.includes('\x1b]0;'), false, 'footer must strip OSC');
  assert.ok(afterLeave.includes(`${sep}bad path.jsonl`), `unexpected footer: ${JSON.stringify(afterLeave)}`);
});

test('tui shutdown waits for active run before sealing on SIGTERM', async () => {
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

  const ws = makeTempDir('jjh-tui-shutdown-race-');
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

  const running = runTui({
    options: { provider: 'openai', model: 'gpt-4o-mini' },
    opts: {},
    io: {
      env: UNICODE_IO_ENV,
      stdin: input,
      stdout: output,
      stderr: { write: (s) => stderr.push(s) },
      process: proc,
    },
    runtime,
  });

  try {
    await waitFor(() => output.chunks.length > 0, 'first frame');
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
});

test('tui double-tap y during approval only approves the current write, never a back-to-back write', async () => {
  const ws = makeTempDir('jjh-tui-double-tap-');
  const session = join(ws, 'double-tap.jsonl');
  const script = join(ws, 'script.json');
  writeFileSync(
    script,
    JSON.stringify([
      {
        kind: 'stream',
        toolCalls: [
          { id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'a.txt', content: 'first\n' }) },
          { id: 'w2', name: 'fs_write', argsRaw: JSON.stringify({ path: 'b.txt', content: 'second\n' }) },
        ],
      },
      { kind: 'stream', text: 'finished both' },
    ]),
  );
  const input = new FakeInput();
  const output = new FakeOutput(110, 30);
  const running = main(
    ['tui', '--provider', 'mock', '--script', script, '--workspace', ws, '--session', session],
    { stdin: input, stdout: output, stderr: { write() {} } },
  );

  await waitFor(() => output.chunks.length > 0, 'first frame');
  input.send('write two files\r');
  await waitFor(() => output.text().includes('approve write a.txt'), 'first approval prompt');

  // Double-tap "yy" in one chunk: must approve only a.txt and still gate b.txt.
  input.send('yy');
  await waitFor(() => output.text().includes('approve write b.txt'), 'second approval prompt');
  assert.equal(readFileSync(join(ws, 'a.txt'), 'utf8'), 'first\n');
  assert.equal(existsSync(join(ws, 'b.txt')), false, 'second write must still wait for explicit approval');

  input.send('n');
  await waitFor(() => output.text().includes('finished both'), 'turn completion');
  assert.equal(existsSync(join(ws, 'b.txt')), false, 'denied second write must not exist');

  input.send('/exit\r');
  assert.equal(await running, 0);
  const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(validateReplay(entries).ok, true);
});

test('tui restores terminal modes and exits 130 on external SIGINT', async () => {
  const ws = makeTempDir('jjh-tui-sigint-');
  const input = new FakeInput();
  const output = new FakeOutput(80, 20);
  const proc = new EventEmitter();
  const running = runTui({
    options: { provider: 'mock', workspaceRoot: ws, sessionPath: join(ws, 'sigint.jsonl') },
    io: { env: UNICODE_IO_ENV, stdin: input, stdout: output, process: proc },
  });
  await waitFor(() => output.chunks.length > 0, 'first frame');
  proc.emit('SIGINT');
  const code = await running;
  assert.equal(code, 130);
  assert.equal(input.raw, false, 'raw mode restored on SIGINT');
  assert.ok(output.chunks.join('').includes('\x1b[?1049l'), 'alt screen left on SIGINT');
  assert.equal(proc.listenerCount('SIGINT'), 0, 'SIGINT listener removed on exit');
});

test('tui pure: wrapProse word-wraps, parseKeys handles paste/newline/mouse, cursor never overflows', () => {
  assert.deepEqual(wrapProse('hello world again', 11), ['hello world', 'again']);
  assert.deepEqual(wrapProse('superlongword ok', 6), ['superl', 'ongwor', 'd ok']);

  const pasted = parseKeys('\x1b[200~line1\r\nline2\x1b[201~');
  assert.deepEqual(pasted, [{ key: 'paste', text: 'line1\nline2' }]);

  // Split bracketed paste across chunks via createKeyParser.
  const parseChunk = createKeyParser();
  assert.deepEqual(parseChunk('\x1b[200~first\n'), []);
  assert.deepEqual(parseChunk('second\x1b[201~\r'), [
    { key: 'paste', text: 'first\nsecond' },
    { key: 'enter' },
  ]);

  // Multiline newline keys & SGR mouse wheel + Ctrl+O.
  assert.deepEqual(
    parseKeys('\x1b[13;2u\x1b\r\x1b[<64;10;5M\x1b[<65;10;5M\x0f').map((k) => k.key),
    ['newline', 'newline', 'wheel-up', 'wheel-down', 'toggle-tools'],
  );

  // Cursor off-by-one: at W=24, available=22, a cursor after 22 chars must wrap to the next row.
  const view = createView();
  const s = renderScreen({
    view,
    width: 24,
    height: 10,
    input: { text: '1234567890123456789012', cursor: 22 },
  });
  assert.equal(s.cursorCol, 3);
  assert.equal(s.cursorRow, 9);
  assert.equal(plain(s.lines[7]), '❯ 1234567890123456789012');
  assert.equal(plain(s.lines[8]), '  ');

  // Multiline composer renders continuation lines and adjusts cursorRow.
  const multi = renderScreen({
    view,
    width: 40,
    height: 14,
    input: { text: 'line one\nline two', cursor: 12 },
  });
  assert.match(plain(multi.lines[11]), /^❯ line one/);
  assert.match(plain(multi.lines[12]), /^· line two/);
  assert.equal(multi.cursorRow, 13);
  assert.equal(multi.cursorCol, 6);
});

test('tui: bracketed paste & Shift+Enter compose multiline prompts without premature submit', async () => {
  const ws = makeTempDir('jjh-tui-paste-');
  const session = join(ws, 'paste.jsonl');
  const script = join(ws, 'script.json');
  writeFileSync(script, JSON.stringify([{ kind: 'stream', text: 'got multiline' }]));
  const input = new FakeInput();
  const output = new FakeOutput(90, 20);
  const running = main(
    ['tui', '--provider', 'mock', '--script', script, '--workspace', ws, '--session', session],
    { stdin: input, stdout: output, stderr: { write() {} } },
  );

  await waitFor(() => output.chunks.length > 0, 'first frame');
  assert.ok(output.chunks.join('').includes('\x1b[?2004h'), 'bracketed paste enabled');
  assert.ok(output.chunks.join('').includes('\x1b[?1006h'), 'SGR mouse enabled');

  // Paste two lines (split across chunks), add Shift+Enter + third line, then submit with Enter.
  input.send('\x1b[200~alpha\r\n');
  input.send('beta\x1b[201~');
  input.send('\x1b[13;2ugamma');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(output.text().includes('got multiline'), false, 'paste/newline must not submit early');

  input.send('\r');
  await waitFor(() => output.text().includes('got multiline'), 'multiline reply');

  input.send('/exit\r');
  assert.equal(await running, 0);
  assert.ok(output.chunks.join('').includes('\x1b[?2004l'), 'bracketed paste disabled on exit');
  assert.ok(output.chunks.join('').includes('\x1b[?1006l'), 'SGR mouse disabled on exit');

  const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(entries.find((e) => e.type === 'user/input')?.data?.text, 'alpha\nbeta\ngamma');
  assert.equal(validateReplay(entries).ok, true);
});

test('tui: mouse wheel scroll badge, Ctrl+O collapsible tool output, and slash commands', async () => {
  const ws = makeTempDir('jjh-tui-features-');
  const session = join(ws, 'features.jsonl');
  const base = createRuntime({
    provider: 'mock',
    model: 'initial-model',
    script: [{ kind: 'summarize', summary: 'compact summary' }],
    workspaceRoot: ws,
    sessionPath: session,
  });
  const jjCalls = [];
  const runtime = {
    ...base,
    config: { ...base.config, provider: 'mock', model: 'initial-model', jjBin: 'jj' },
    inner: { model: 'initial-model' },
    process: {
      async exec(argv) {
        jjCalls.push(argv);
        if (argv[1] === 'status') return { exitCode: 0, stdout: 'M src/app.js\n', stderr: '' };
        if (argv[1] === 'diff') return { exitCode: 0, stdout: '+added line\n-removed line\n', stderr: '' };
        if (argv[1] === 'undo') return { exitCode: 0, stdout: 'Undid operation abc123\n', stderr: '' };
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  };
  // Seed a tool call + result with rich output so we can verify Ctrl+O toggling, plus enough lines to scroll.
  base.session.append('tool/call', { toolCallId: 't1', name: 'fs_read', argsRaw: '{"path":"a.txt"}' });
  base.session.append('tool/result', {
    toolCallId: 't1',
    name: 'fs_read',
    isError: false,
    denied: false,
    content: '<tool_result tool="fs_read" call="t1" ok="true">\nSECRET_COLLAPSIBLE_PAYLOAD\n</tool_result>',
    ui: { summary: 'read a.txt (1 line)' },
  });
  for (let i = 1; i <= 25; i++) {
    base.session.append('llm/stream', { assistant: { text: `history-line-${i}` } });
  }

  const input = new FakeInput();
  const output = new FakeOutput(90, 16);
  const running = runTui({
    options: { provider: 'mock', model: 'initial-model', workspaceRoot: ws },
    io: { env: UNICODE_IO_ENV, stdin: input, stdout: output, process: new EventEmitter() },
    runtime,
  });

  await waitFor(() => output.text().includes('history-line-25'), 'initial render');
  assert.equal(output.text().includes('SECRET_COLLAPSIBLE_PAYLOAD'), false, 'tool output collapsed by default');

  // Wheel up shows scroll indicator in status bar.
  input.send('\x1b[<64;10;5M');
  await waitFor(() => plain(output.chunks.at(-1)).includes('↑ 3 lines'), 'scroll badge');
  input.send('\x1b[<65;10;5M');
  await waitFor(() => !plain(output.chunks.at(-1)).includes('↑ '), 'scrolled back to bottom');

  // /model switches model live and updates header.
  input.send('/model next-gen-model\r');
  await waitFor(() => plain(output.chunks.at(-1)).includes('mock:next-gen-model'), '/model update');
  assert.equal(runtime.config.model, 'next-gen-model');
  assert.equal(runtime.inner.model, 'next-gen-model');

  // /status, /diff, /undo invoke confined jj commands.
  input.send('/status\r');
  await waitFor(() => output.text().includes('M src/app.js'), '/status output');
  input.send('/diff\r');
  await waitFor(() => output.text().includes('+added line'), '/diff output');
  input.send('/undo\r');
  await waitFor(() => output.text().includes('Undid operation abc123'), '/undo output');
  assert.deepEqual(jjCalls, [['jj', 'status'], ['jj', 'diff'], ['jj', 'undo']]);

  // /compact runs compaction cleanly and reports token reduction.
  input.send('/compact\r');
  await waitFor(() => output.text().includes('compacted ('), '/compact output');

  // Ctrl+O expands tool output; jump to top to see the seeded tool block.
  input.send('\x0f');
  for (let i = 0; i < 15; i++) input.send('\x1b[5~');
  await waitFor(() => output.text().includes('SECRET_COLLAPSIBLE_PAYLOAD'), 'expanded tool output');

  input.send('/exit\r');
  assert.equal(await running, 0);
});

test('tui sessionInfo handles Windows backslash paths cleanly', async () => {
  const ws = makeTempDir('jjh-tui-winpath-');
  const base = createRuntime({ provider: 'mock', workspaceRoot: ws, sessionPath: join(ws, 'win.jsonl') });
  const fakeSession = Object.create(base.session);
  Object.defineProperty(fakeSession, 'header', {
    value: { ...base.session.header, workspaceRoot: 'C:\\Users\\dev\\my-jj-repo\\' },
  });
  const input = new FakeInput();
  const output = new FakeOutput(90, 14);
  const running = runTui({
    options: { provider: 'mock', workspaceRoot: ws },
    io: { env: UNICODE_IO_ENV, stdin: input, stdout: output, process: new EventEmitter() },
    runtime: { ...base, session: fakeSession },
  });
  await waitFor(() => output.text().includes('my-jj-repo'), 'header with windows folder name');
  assert.match(output.text(), /my-jj-repo/);
  input.send('\x03');
  assert.equal(await running, 0);
});

test('tui welcome screen shows the logo when it fits and clears once messages arrive', () => {
  const emptyView = createView();
  const wide = renderScreen({
    view: emptyView,
    width: 90,
    height: 24,
    providerLabel: 'venice:deepseek-v4-1-flash-1017-uncensored',
    sessionLabel: 'jj-harness · session 12345678',
  });
  const widePlain = wide.lines.map(plain);
  assert.ok(widePlain.some((l) => l.includes('jj-harness')), 'welcome title shown on tall empty frame');
  assert.ok(widePlain.some((l) => l.includes('session 12345678')), 'welcome session shown on tall empty frame');
  assert.ok(widePlain.some((l) => l.includes('Ctrl+C abort/exit')), 'welcome hints shown on tall empty frame');
  assert.ok(widePlain.some((l) => /[\u2801-\u28ff]/.test(l)), 'hand logo shown on tall wide frame');
  for (const line of widePlain) assert.ok(displayWidth(line) <= 90, `line overflow: ${line}`);

  // Short viewports omit the welcome splash so frames stay uncluttered.
  const tight = renderScreen({ view: emptyView, width: 90, height: 12 });
  assert.equal(tight.lines.map(plain).some((l) => l.includes('Ctrl+C abort/exit')), false);

  // Narrow, colorless, ASCII terminals get the plain text welcome.
  const plainOnly = renderScreen({ view: emptyView, width: 40, height: 24, unicode: false, color: 'none' });
  assert.ok(plainOnly.lines.map(plain).some((l) => l.includes('jj-harness')), 'welcome title shown without color');
  assert.equal(plainOnly.lines.map(plain).some((l) => /[▀▄\u2801-\u28ff]/.test(l)), false, 'no art in ASCII mode');

  // Once a message arrives, the transcript replaces the welcome splash.
  ingestEvent(emptyView, { type: 'user/input', data: { text: 'hello' } });
  const active = renderScreen({ view: emptyView, width: 90, height: 24 });
  assert.equal(active.lines.map(plain).some((l) => l.includes('Ctrl+C abort/exit')), false);
  assert.ok(active.lines.map(plain).some((l) => l.includes('hello')));
});
