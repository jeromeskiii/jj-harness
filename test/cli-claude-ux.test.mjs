// Claude-style CLI UX: zero-verb default, -p/--print + piped stdin, ~/.jjh/config.json,
// -c/--continue & -r/--resume prefix + --fork-session, --output-format, and --permission-mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { makeTempDir } from './tmp-helper.mjs';
import { main } from '../src/cli/main.mjs';
import { createView, ingestEvent } from '../src/cli/tui.mjs';
import { deriveMessages, validateReplay } from '../src/session/derive.mjs';

function captureIo(stdin = { isTTY: false }) {
  const out = [];
  const err = [];
  return {
    io: {
      stdout: { write: (s) => out.push(s) },
      stderr: { write: (s) => err.push(s) },
      stdin,
    },
    stdoutText: () => out.join(''),
    stderrText: () => err.join(''),
  };
}

class FakeTtyInput extends EventEmitter {
  constructor() {
    super();
    this.isTTY = true;
  }
  setRawMode() {}
  setEncoding() {}
  resume() {}
  pause() {}
}

class FakeTtyOutput extends EventEmitter {
  constructor() {
    super();
    this.isTTY = true;
    this.columns = 100;
    this.rows = 30;
    this.chunks = [];
  }
  write(s) {
    this.chunks.push(String(s));
  }
  text() {
    return this.chunks.join('');
  }
}

test('config command persists defaults, refuses secrets/invalid keys, and powers zero-flag -p runs', async () => {
  const ws = makeTempDir('jjh-config-');
  const cfgPath = join(ws, 'config.json');
  const sessions = join(ws, 'sessions');

  // Set provider default
  const setCap = captureIo();
  assert.equal(await main(['config', 'set', 'provider', 'mock', '--config', cfgPath], setCap.io), 0);
  assert.match(setCap.stdoutText(), /set provider=mock/);

  // Get & list
  const getCap = captureIo();
  assert.equal(await main(['config', 'get', 'provider', '--config', cfgPath], getCap.io), 0);
  assert.equal(getCap.stdoutText().trim(), 'mock');

  const listCap = captureIo();
  assert.equal(await main(['config', 'list', '--config', cfgPath, '--json'], listCap.io), 0);
  assert.equal(JSON.parse(listCap.stdoutText()).config.provider, 'mock');

  // Secrets and unknown keys are refused (exit 2)
  for (const args of [
    ['config', 'set', 'apiKey', 'sk-nope', '--config', cfgPath],
    ['config', 'set', 'unknownKey', 'val', '--config', cfgPath],
    ['config', 'set', 'provider', 'bogus', '--config', cfgPath],
  ]) {
    const bad = captureIo();
    assert.equal(await main(args, bad.io), 2, args.join(' '));
  }

  // Zero-verb -p run inherits provider from config (no --provider flag needed!)
  const runCap = captureIo();
  const exit = await main(
    ['-p', 'hello world', '--config', cfgPath, '--workspace', ws, '--session-dir', sessions],
    runCap.io,
  );
  assert.equal(exit, 0, runCap.stderrText());
  assert.equal(runCap.stdoutText().trim(), 'ok');
  assert.match(runCap.stderrText(), /session:/);

  // --config none bypasses the config file and fails closed when JJH_PROVIDER is unset
  const savedProvider = process.env.JJH_PROVIDER;
  delete process.env.JJH_PROVIDER;
  try {
    const noCfg = captureIo();
    assert.equal(await main(['-p', 'hello', '--config', 'none', '--workspace', ws], noCfg.io), 2);
    assert.match(noCfg.stderrText(), /missing --provider/);
  } finally {
    if (savedProvider !== undefined) process.env.JJH_PROVIDER = savedProvider;
  }

  // Unset removes key
  const unsetCap = captureIo();
  assert.equal(await main(['config', 'unset', 'provider', '--config', cfgPath], unsetCap.io), 0);
  const afterGet = captureIo();
  assert.equal(await main(['config', 'get', 'provider', '--config', cfgPath, '--json'], afterGet.io), 0);
  assert.equal(JSON.parse(afterGet.stdoutText()).value, null);
});

test('-p reads piped stdin alone and combined with prompt text, and -v prints version', async () => {
  const ver = captureIo();
  assert.equal(await main(['-v'], ver.io), 0);
  assert.match(ver.stdoutText(), /^jjh \d+\.\d+\.\d+/);

  const ws = makeTempDir('jjh-pipe-');
  const session = join(ws, 'pipe.jsonl');
  const piped = Readable.from(['diff --git a/a.js b/a.js\n+const x = 1;\n']);
  piped.isTTY = false;
  const cap = captureIo(piped);
  const exit = await main(
    ['-p', 'review this diff', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session', session],
    cap.io,
  );
  assert.equal(exit, 0, cap.stderrText());
  assert.equal(cap.stdoutText().trim(), 'ok');

  const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const userInput = entries.find((e) => e.type === 'user/input');
  assert.match(userInput.data.text, /^review this diff\n\ndiff --git/);

  // Piped stdin alone (no positional prompt)
  const session2 = join(ws, 'pipe2.jsonl');
  const pipedOnly = Readable.from(['summarize me\n']);
  pipedOnly.isTTY = false;
  const cap2 = captureIo(pipedOnly);
  assert.equal(
    await main(['-p', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session', session2], cap2.io),
    0,
  );
  const entries2 = readFileSync(session2, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(entries2.find((e) => e.type === 'user/input').data.text, 'summarize me');
});

test('--output-format supports text, single-object json, and stream-json, and rejects conflicts', async () => {
  const ws = makeTempDir('jjh-outfmt-');
  const sessions = join(ws, 'sessions');

  // Single JSON object (only 1 line, type === 'final')
  const jsonCap = captureIo();
  assert.equal(
    await main(
      ['-p', 'hi', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session-dir', sessions, '--output-format', 'json'],
      jsonCap.io,
    ),
    0,
  );
  const jsonLines = jsonCap.stdoutText().trim().split('\n');
  assert.equal(jsonLines.length, 1);
  const final = JSON.parse(jsonLines[0]);
  assert.equal(final.type, 'final');
  assert.equal(final.ok, true);
  assert.equal(final.text, 'ok');
  assert.equal(final.validationOk, true);

  // stream-json emits multiple NDJSON records
  const streamCap = captureIo();
  assert.equal(
    await main(
      ['-p', 'hi', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session-dir', sessions, '--output-format', 'stream-json'],
      streamCap.io,
    ),
    0,
  );
  const streamLines = streamCap.stdoutText().trim().split('\n');
  assert.ok(streamLines.length > 2);
  assert.equal(JSON.parse(streamLines[0]).type, 'session');
  assert.equal(JSON.parse(streamLines.at(-1)).type, 'final');

  // Invalid format and --json conflict exit 2
  const bad = captureIo();
  assert.equal(
    await main(['-p', 'hi', '--provider', 'mock', '--config', 'none', '--output-format', 'yaml'], bad.io),
    2,
  );
  const conflict = captureIo();
  assert.equal(
    await main(['-p', 'hi', '--provider', 'mock', '--config', 'none', '--json', '--output-format', 'text'], conflict.io),
    2,
  );
});

test('--permission-mode plan denies writes, acceptEdits allows writes without --yes, invalid exits 2', async () => {
  const ws = makeTempDir('jjh-perm-');
  const script = join(ws, 'write-script.json');
  writeFileSync(
    script,
    JSON.stringify([
      {
        kind: 'stream',
        toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'note.txt', content: 'hi\n' }) }],
      },
      { kind: 'stream', text: 'done' },
    ]),
  );

  // plan mode: read-only, denies fs_write
  const planCap = captureIo();
  assert.equal(
    await main(
      [
        '-p', 'write a note',
        '--provider', 'mock',
        '--script', script,
        '--permission-mode', 'plan',
        '--config', 'none',
        '--workspace', ws,
        '--session-dir', join(ws, 's1'),
        '--output-format', 'json',
      ],
      planCap.io,
    ),
    0,
  );
  assert.equal(existsSync(join(ws, 'note.txt')), false, 'plan mode must not write files');

  // acceptEdits mode: auto-approves fs_write without --yes
  const editCap = captureIo();
  assert.equal(
    await main(
      [
        '-p', 'write a note',
        '--provider', 'mock',
        '--script', script,
        '--permission-mode', 'acceptEdits',
        '--config', 'none',
        '--workspace', ws,
        '--session-dir', join(ws, 's2'),
        '--output-format', 'json',
      ],
      editCap.io,
    ),
    0,
  );
  assert.equal(readFileSync(join(ws, 'note.txt'), 'utf8'), 'hi\n');

  // Invalid permission mode exits 2
  const bad = captureIo();
  assert.equal(
    await main(['-p', 'hi', '--provider', 'mock', '--config', 'none', '--permission-mode', 'yolo'], bad.io),
    2,
  );
});

test('-c auto-forks a sealed workspace session, -r resolves unique id prefixes, and both validate cleanly', async () => {
  const ws = makeTempDir('jjh-continue-');
  const sessions = join(ws, 'sessions');

  // Turn 1: creates a normal sealed session
  const t1 = captureIo();
  assert.equal(
    await main(
      ['-p', 'first question', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session-dir', sessions, '--output-format', 'json'],
      t1.io,
    ),
    0,
  );
  const f1 = JSON.parse(t1.stdoutText().trim());
  const parentBefore = readFileSync(f1.sessionPath, 'utf8');

  // Turn 2: jjh -c -p "follow up" forks from sealed session without touching parent
  const t2 = captureIo();
  assert.equal(
    await main(
      ['-c', '-p', 'follow up', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session-dir', sessions, '--output-format', 'json'],
      t2.io,
    ),
    0,
    t2.stderrText(),
  );
  const f2 = JSON.parse(t2.stdoutText().trim());
  assert.notEqual(f2.sessionId, f1.sessionId);
  assert.equal(f2.parentSessionId, f1.sessionId);
  assert.equal(f2.validationOk, true);
  assert.equal(readFileSync(f1.sessionPath, 'utf8'), parentBefore, 'parent sealed session remains byte-identical');

  // Derived messages of the child contain both turn 1 and turn 2
  const childEntries = readFileSync(f2.sessionPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(validateReplay(childEntries).ok, true);
  const msgs = deriveMessages(childEntries);
  assert.ok(msgs.some((m) => m.role === 'user' && m.content === 'first question'));
  assert.ok(msgs.some((m) => m.role === 'user' && m.content === 'follow up'));

  // TUI reducer rehydrates forked compaction event into visible blocks
  const view = createView();
  for (const e of childEntries.slice(1)) ingestEvent(view, e);
  assert.ok(view.blocks.some((b) => b.role === 'info' && b.text.includes('continued from session')));
  assert.ok(view.blocks.some((b) => b.role === 'user' && b.text === 'first question'));

  // Turn 3: -r <8-char prefix> --fork-session resolves by prefix and forks cleanly
  const prefix = f1.sessionId.slice(0, 8);
  const t3 = captureIo();
  assert.equal(
    await main(
      ['-r', prefix, '--fork-session', '-p', 'branched turn', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session-dir', sessions, '--output-format', 'json'],
      t3.io,
    ),
    0,
    t3.stderrText(),
  );
  const f3 = JSON.parse(t3.stdoutText().trim());
  assert.equal(f3.parentSessionId, f1.sessionId);
  assert.equal(f3.validationOk, true);

  // -c in an empty workspace fails closed with exit 2
  const emptyWs = makeTempDir('jjh-empty-ws-');
  const noSess = captureIo();
  assert.equal(
    await main(['-c', '-p', 'hi', '--provider', 'mock', '--config', 'none', '--workspace', emptyWs, '--session-dir', sessions], noSess.io),
    2,
  );
  assert.match(noSess.stderrText(), /no sessions found/);
});

test('zero-verb jjh "prompt" in a TTY launches TUI and runs the initial prompt automatically', async () => {
  const ws = makeTempDir('jjh-tty-initial-');
  const session = join(ws, 'tty.jsonl');
  const stdin = new FakeTtyInput();
  const stdout = new FakeTtyOutput();
  const err = [];
  const io = { stdin, stdout, stderr: { write: (s) => err.push(s) } };

  const runPromise = main(
    ['hello from zero-verb', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session', session],
    io,
  );
  // Wait briefly for the initial mock turn to finish, then send Ctrl+C to seal & exit
  await new Promise((r) => setTimeout(r, 80));
  stdin.emit('data', '\x03');
  const code = await runPromise;
  assert.equal(code, 0, err.join(''));
  const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(entries.find((e) => e.type === 'user/input')?.data?.text, 'hello from zero-verb');
  assert.equal(validateReplay(entries).ok, true);
});

test('explicit jjh tui "<prompt>" forwards positional prompt into the TUI', async () => {
  const ws = makeTempDir('jjh-tui-positional-');
  const session = join(ws, 'tui-pos.jsonl');
  const stdin = new FakeTtyInput();
  const stdout = new FakeTtyOutput();
  const err = [];
  const io = { stdin, stdout, stderr: { write: (s) => err.push(s) } };

  const runPromise = main(
    ['tui', 'hello', 'from', 'explicit', 'tui', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session', session],
    io,
  );
  await new Promise((r) => setTimeout(r, 80));
  stdin.emit('data', '\x03');
  const code = await runPromise;
  assert.equal(code, 0, err.join(''));
  const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(entries.find((e) => e.type === 'user/input')?.data?.text, 'hello from explicit tui');
  assert.equal(validateReplay(entries).ok, true);
});

test('jjh chat honors --no-seal and aborts an in-flight turn on SIGINT without exiting', async () => {
  let reqCount = 0;
  let firstReqSeen;
  const firstReqGate = new Promise((resolve) => {
    firstReqSeen = resolve;
  });
  let firstRes = null;
  const srv = createServer((req, res) => {
    reqCount += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    if (reqCount === 1) {
      firstRes = res;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' }, finish_reason: null }] })}\n\n`);
      firstReqSeen();
      req.on('close', () => {
        try { res.end(); } catch { /* ignore */ }
      });
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'recovered' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();

  const ws = makeTempDir('jjh-chat-ctrlc-');
  const session = join(ws, 'chat.jsonl');
  const stdin = new PassThrough();
  stdin.isTTY = false;
  const out = [];
  const err = [];
  const proc = new EventEmitter();
  const io = {
    stdin,
    stdout: { write: (s) => out.push(String(s)) },
    stderr: { write: (s) => err.push(String(s)) },
    process: proc,
  };

  try {
    const running = main(
      [
        'chat',
        '--provider', 'openai',
        '--model', 'gpt-4o-mini',
        '--api-key', 'sk-test',
        '--base-url', `http://127.0.0.1:${port}/v1`,
        '--config', 'none',
        '--workspace', ws,
        '--session', session,
        '--no-seal',
      ],
      io,
    );

    stdin.write('first turn\n');
    await firstReqGate;
    proc.emit('SIGINT');

    const startWait = Date.now();
    while (!err.join('').includes('aborted')) {
      if (Date.now() - startWait > 5000) throw new Error(`timed out waiting for aborted turn: ${err.join('')}`);
      await new Promise((r) => setTimeout(r, 10));
    }

    // Chat stays open for the next turn after an abort.
    stdin.write('second turn\n');
    const startWait2 = Date.now();
    while (!out.join('').includes('recovered')) {
      if (Date.now() - startWait2 > 5000) throw new Error(`timed out waiting for second turn: ${out.join('')}`);
      await new Promise((r) => setTimeout(r, 10));
    }

    // Idle SIGINT closes chat cleanly.
    proc.emit('SIGINT');
    const code = await running;
    assert.equal(code, 0, err.join(''));
    assert.equal(proc.listenerCount('SIGINT'), 0, 'SIGINT listener removed on exit');

    // --no-seal left the session unsealed and resumable.
    const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.notEqual(entries.at(-1).type, 'session/seal', 'chat --no-seal must not seal the session');
    assert.equal(validateReplay(entries).ok, true);
  } finally {
    try { firstRes?.end(); } catch { /* ignore */ }
    srv.close();
  }
});
