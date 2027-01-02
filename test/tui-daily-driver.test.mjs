// Daily-driver TUI features: approval diff previews, @file / slash autocomplete, context + cost
// meter, queued steering, and auto-detected verification.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeTempDir } from './tmp-helper.mjs';
import { main } from '../src/cli/main.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { Config, detectVerifyArgv } from '../src/runtime/config.mjs';
import { approvalPreview } from '../src/cli/approval-preview.mjs';
import {
  completionFor,
  createView,
  estimateCostUsd,
  fuzzyScore,
  ingestEvent,
  listWorkspaceFiles,
  renderScreen,
  runTui,
  SLASH_COMMANDS,
} from '../src/cli/tui.mjs';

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
  constructor(columns = 100, rows = 28) {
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

test('approval preview shows edit diffs, write content, and process details', () => {
  const edit = approvalPreview({
    tier: 'write',
    tool: 'fs_edit',
    path: 'a.js',
    args: { path: 'a.js', oldText: 'one\ntwo\n', newText: 'one\nTWO\n' },
  });
  assert.deepEqual(edit, [
    { kind: 'del', text: 'one' },
    { kind: 'del', text: 'two' },
    { kind: 'add', text: 'one' },
    { kind: 'add', text: 'TWO' },
  ]);

  const write = approvalPreview({
    tier: 'write',
    tool: 'fs_write',
    path: 'new.txt',
    args: { path: 'new.txt', content: 'alpha\nbeta\n' },
  });
  assert.deepEqual(write, [
    { kind: 'add', text: 'alpha' },
    { kind: 'add', text: 'beta' },
  ]);

  const many = approvalPreview(
    { tier: 'write', tool: 'fs_write', path: 'big.txt', args: { content: Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n') } },
    { maxLines: 4 },
  );
  assert.equal(many.length, 4);
  assert.equal(many.at(-1).kind, 'meta');
  assert.match(many.at(-1).text, /\+7 more lines/);

  const proc = approvalPreview({
    tier: 'process',
    tool: 'process_exec',
    argv: ['npm', 'test'],
    args: { argv: ['npm', 'test'], cwd: 'packages/app', timeoutMs: 5000 },
  });
  assert.deepEqual(proc, [
    { kind: 'cmd', text: 'npm test' },
    { kind: 'meta', text: 'cwd: packages/app' },
    { kind: 'meta', text: 'timeout: 5000ms' },
  ]);
  assert.deepEqual(approvalPreview({ tier: 'write', tool: 'fs_write', path: 'a.txt' }), []);
});

test('renderScreen approval panel renders colored diff lines above the composer and fits the frame', () => {
  const view = createView();
  const screen = renderScreen({
    view,
    width: 60,
    height: 16,
    input: { text: '', cursor: 0 },
    approval: {
      tier: 'write',
      tool: 'fs_edit',
      path: 'app.js',
      args: { oldText: 'const x = 1;', newText: 'const x = 2;' },
    },
  });
  const raw = screen.lines.join('\n');
  const text = plain(raw);
  assert.match(text, /approve write app\.js \(fs_edit\)/);
  assert.match(text, /- const x = 1;/);
  assert.match(text, /\+ const x = 2;/);
  assert.ok(raw.includes('\x1b[31m'), 'removed line is red');
  assert.ok(raw.includes('\x1b[32m'), 'added line is green');
  for (const line of screen.lines) assert.ok(plain(line).length <= 60, `line too wide: ${plain(line)}`);
});

test('jjh tui: approval bar shows the write diff before the user answers', async () => {
  const ws = makeTempDir('jjh-tui-preview-');
  const session = join(ws, 'tui.jsonl');
  const script = join(ws, 'script.json');
  writeFileSync(
    script,
    JSON.stringify([
      {
        kind: 'stream',
        toolCalls: [
          { id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'a.txt', content: 'hello preview\n' }) },
        ],
      },
      { kind: 'stream', text: 'done' },
    ]),
  );
  const input = new FakeInput();
  const output = new FakeOutput(100, 26);
  const running = main(
    ['tui', '--provider', 'mock', '--script', script, '--workspace', ws, '--session', session],
    { stdin: input, stdout: output, stderr: { write() {} } },
  );

  await waitFor(() => output.chunks.length > 0, 'first frame');
  input.send('write it\r');
  await waitFor(() => output.text().includes('approve write a.txt'), 'approval prompt');
  assert.match(output.text(), /\+ hello preview/, 'diff preview shown before approval');
  assert.ok(output.text().includes('fs_write'), 'tool named');

  input.send('y');
  await waitFor(() => output.text().includes('done'), 'turn completion');
  input.send('/exit\r');
  assert.equal(await running, 0);
});

test('completion: fuzzy matching, slash palette, @file picker, and workspace listing', () => {
  assert.ok(fuzzyScore('st', '/status') !== null);
  assert.ok(fuzzyScore('st', 'src/app/status.js') !== null);
  assert.equal(fuzzyScore('zzz', 'status'), null);
  assert.ok(fuzzyScore('app', 'src/app.js') > fuzzyScore('app', 'xxaaxpp'));

  const cmds = completionFor('/st', 3);
  assert.equal(cmds.type, 'command');
  assert.equal(cmds.items[0].label, '/status');
  assert.equal(cmds.start, 0);
  assert.equal(cmds.items[0].insert, '/status ');
  assert.equal(completionFor('/zzzz', 5), null);

  const files = ['src/main.js', 'src/app.js', 'README.md'];
  const at = completionFor('look at @src/ma', 'look at @src/ma'.length, { files });
  assert.equal(at.type, 'file');
  assert.equal(at.items[0].label, '@src/main.js');
  assert.equal(at.start, 'look at '.length);
  assert.equal(at.end, 'look at @src/ma'.length);
  assert.equal(completionFor('email@example.com', 17, { files }), null);
  assert.equal(SLASH_COMMANDS.some((c) => c.name === '/status'), true);

  const ws = makeTempDir('jjh-tui-files-');
  mkdirSync(join(ws, 'src'), { recursive: true });
  mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(ws, 'README.md'), 'hi');
  writeFileSync(join(ws, 'src', 'main.js'), 'x');
  writeFileSync(join(ws, 'node_modules', 'pkg', 'index.js'), 'y');
  const listed = listWorkspaceFiles(ws);
  assert.deepEqual(listed, ['README.md', 'src/main.js']);
});

test('renderScreen renders the completion popup with selected highlight and queued prompt row', () => {
  const view = createView();
  const screen = renderScreen({
    view,
    width: 60,
    height: 14,
    input: { text: '@', cursor: 1 },
    completion: {
      type: 'file',
      items: [
        { label: '@src/main.js', detail: '' },
        { label: '@README.md', detail: '' },
      ],
      selected: 1,
    },
    queue: ['next instruction', 'another'],
  });
  const text = plain(screen.lines.join('\n'));
  assert.match(text, /@src\/main\.js/);
  assert.match(text, /@README\.md/);
  assert.match(text, /↳ queued: next instruction  \(\+1 more\)/);
  const selectedLine = screen.lines.find((l) => plain(l).includes('@README.md'));
  assert.ok(selectedLine.includes('\x1b[7m'), 'selected completion row is inverse');
  for (const line of screen.lines) assert.ok(plain(line).length <= 60);
});

test('jjh tui: @file picker + / command palette with Tab acceptance and arrow selection', async () => {
  const ws = makeTempDir('jjh-tui-complete-');
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'a.txt'), 'a');
  writeFileSync(join(ws, 'src', 'b.js'), 'b');
  const sessionDir = makeTempDir('jjh-tui-complete-sess-');
  const base = createRuntime({ provider: 'mock', workspaceRoot: ws, sessionPath: join(sessionDir, 's.jsonl') });
  const jjCalls = [];
  const runtime = {
    ...base,
    config: { ...base.config, workspaceRoot: ws, jjBin: 'jj' },
    process: {
      async exec(argv) {
        jjCalls.push(argv);
        return { exitCode: 0, stdout: 'clean\n', stderr: '' };
      },
    },
  };
  const input = new FakeInput();
  const output = new FakeOutput(90, 22);
  const running = runTui({
    options: { provider: 'mock', workspaceRoot: ws },
    io: { stdin: input, stdout: output, process: new EventEmitter() },
    runtime,
  });
  await waitFor(() => output.chunks.length > 0, 'first frame');

  // @file picker opens on @, arrow down selects the second entry (src/b.js), Tab inserts the path.
  input.send('check @');
  await waitFor(() => output.text().includes('@a.txt') && output.text().includes('@src/b.js'), '@file popup');
  input.send('\x1b[B');
  await new Promise((r) => setTimeout(r, 20));
  input.send('\t');
  await waitFor(() => output.text().includes('❯ check src/b.js'), 'file completion applied');
  input.send('\x15'); // Ctrl+U clears the input

  // Slash palette opens on /, Tab accepts, Enter runs the command.
  input.send('/st');
  await waitFor(() => output.text().includes('show commands') || output.text().includes('jj status'), 'slash popup');
  input.send('\t');
  await waitFor(() => output.text().includes('❯ /status'), 'slash completion applied');
  input.send('\r');
  await waitFor(() => output.text().includes('clean'), '/status ran');
  assert.deepEqual(jjCalls, [['jj', 'status']]);

  input.send('/exit\r');
  assert.equal(await running, 0);
});

test('context meter and cost estimate render in the status row', () => {
  const view = createView();
  ingestEvent(view, { type: 'turn/begin', data: { turn: 1 } });
  ingestEvent(view, { type: 'step/begin', data: { step: 1 } });
  ingestEvent(view, {
    type: 'cache/usage',
    data: { inputTokens: 60000, outputTokens: 1000, cacheReadTokens: 0 },
  });
  assert.equal(view.contextTokens, 61000);

  const known = renderScreen({
    view,
    width: 110,
    height: 12,
    model: 'gpt-4o-mini',
    contextWindow: 128000,
  });
  const text = plain(known.lines.at(-1));
  assert.match(text, /ctx 48%/);
  assert.match(text, /60k in 1k out/);
  assert.match(text, /\$0\.0096/);

  const unknown = renderScreen({
    view,
    width: 110,
    height: 12,
    model: 'mystery-model',
    contextWindow: 128000,
  });
  const unknownText = plain(unknown.lines.at(-1));
  assert.match(unknownText, /ctx 48%/);
  assert.equal(unknownText.includes('$'), false);

  assert.equal(estimateCostUsd('gpt-4o-mini', { input: 1_000_000, output: 0 }), 0.15);
  assert.equal(estimateCostUsd('gpt-4o-mini-2024', { input: 2_000_000, output: 0 }), 0.3);
  assert.equal(estimateCostUsd('venice-model', { input: 1, output: 1 }), null);
});

test('jjh tui: Enter while streaming queues the next prompt and runs it after the turn settles', async () => {
  const ws = makeTempDir('jjh-tui-queue-');
  const sessionPath = join(ws, 'q.jsonl');
  const baseRuntime = createRuntime({ provider: 'mock', workspaceRoot: ws, sessionPath });
  const calls = [];
  const gates = [];
  const runtime = {
    session: baseRuntime.session,
    config: baseRuntime.config,
    run({ text }) {
      calls.push(text);
      baseRuntime.session.append('turn/begin', { turn: calls.length });
      baseRuntime.session.append('user/input', { text });
      return new Promise((resolve) => {
        gates.push(() => {
          baseRuntime.session.append('turn/end', { turn: calls.length, reason: 'completed' });
          resolve({ ok: true, stopReason: 'completed' });
        });
      });
    },
  };
  const input = new FakeInput();
  const output = new FakeOutput(90, 22);
  const running = runTui({
    options: { provider: 'mock', workspaceRoot: ws },
    io: { stdin: input, stdout: output, process: new EventEmitter() },
    runtime,
  });
  await waitFor(() => output.chunks.length > 0, 'first frame');

  input.send('first\r');
  await waitFor(() => calls.length === 1 && output.text().includes('working'), 'first turn running');
  input.send('second\r');
  await waitFor(() => output.text().includes('↳ queued: second'), 'queued row shown');
  assert.equal(calls.length, 1, 'queued prompt does not start before the active turn settles');

  gates[0]();
  await waitFor(() => calls.length === 2, 'queued prompt auto-started');
  assert.deepEqual(calls, ['first', 'second']);
  assert.match(output.text(), /❯ first/);
  assert.match(output.text(), /❯ second/);

  gates[1]();
  await waitFor(() => / ready/.test(plain(output.chunks.at(-1))), 'idle after queue drains');
  input.send('/exit\r');
  assert.equal(await running, 0);
});

test('config auto-detects a fast verify command from package.json / tsconfig', () => {
  const ws = makeTempDir('jjh-autoverify-');
  writeFileSync(join(ws, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', typecheck: 'tsc --noEmit' } }));
  assert.deepEqual(detectVerifyArgv(ws), [
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    'run',
    '--silent',
    'typecheck',
  ]);
  const cfg = Config.load({ workspaceRoot: ws, configPath: 'none', trustProject: true, env: { ...process.env, JJH_AUTO_VERIFY: '' } });
  assert.equal(cfg.verifyArgv[0], process.platform === 'win32' ? 'npm.cmd' : 'npm');
  assert.ok(cfg.allowlist.includes(cfg.verifyArgv[0]), 'detected verifier is allowlisted');

  const off = Config.load({ workspaceRoot: ws, configPath: 'none', env: { ...process.env, JJH_AUTO_VERIFY: 'off' } });
  assert.equal(off.verifyArgv, null);
  const explicit = Config.load({
    workspaceRoot: ws,
    configPath: 'none',
    verifyArgv: ['node', '-v'],
    env: { ...process.env, JJH_AUTO_VERIFY: '' },
  });
  assert.deepEqual(explicit.verifyArgv, ['node', '-v']);

  const checkWs = makeTempDir('jjh-autoverify-check-');
  writeFileSync(join(checkWs, 'package.json'), JSON.stringify({ scripts: { check: 'eslint .' } }));
  assert.deepEqual(detectVerifyArgv(checkWs), [
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    'run',
    '--silent',
    'check',
  ]);

  const testOnly = makeTempDir('jjh-autoverify-testonly-');
  writeFileSync(join(testOnly, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  assert.equal(detectVerifyArgv(testOnly), null);

  const tsWs = makeTempDir('jjh-autoverify-ts-');
  writeFileSync(join(tsWs, 'tsconfig.json'), '{}');
  writeFileSync(join(tsWs, 'package.json'), JSON.stringify({ devDependencies: { typescript: '^5.0.0' } }));
  mkdirSync(join(tsWs, 'node_modules', 'typescript', 'bin'), { recursive: true });
  writeFileSync(join(tsWs, 'node_modules', 'typescript', 'bin', 'tsc'), '#!/usr/bin/env node\n');
  assert.deepEqual(detectVerifyArgv(tsWs), ['node', 'node_modules/typescript/bin/tsc', '--noEmit']);

  const runtime = createRuntime({
    provider: 'mock',
    workspaceRoot: ws,
    sessionPath: join(ws, 'auto.jsonl'),
    trustProject: true,
    sessionDir: ws,
  });
  assert.ok(Array.isArray(runtime.config.verifyArgv), 'runtime config carries the detected verifier');
});

test('compact live completion tracks selection through resize and grapheme editing', async () => {
  const ws = makeTempDir('jjh-tui-compact-completion-');
  for (let i = 0; i < 6; i++) writeFileSync(join(ws, `a${i}.txt`), 'fixture');
  const sessionDir = makeTempDir('jjh-tui-compact-sess-');
  const runtime = createRuntime({ provider:'mock', workspaceRoot:ws, sessionPath:join(sessionDir,'s.jsonl') });
  const input = new FakeInput(), output = new FakeOutput(40, 8);
  const current = () => plain(output.chunks.at(-1) ?? '');
  const running = runTui({options:{provider:'mock',workspaceRoot:ws},io:{stdin:input,stdout:output,process:new EventEmitter(),env:{NO_COLOR:'1',CLI_ASCII:'1'}},runtime});
  try {
    await waitFor(()=>output.chunks.length>0,'first frame');
    input.send('👩‍💻 @');
    await waitFor(()=>current().includes('> @a0.txt'),'initial selection');
    input.send('\x1b[B'.repeat(5));
    await waitFor(()=>current().includes('> @a5.txt'),'last selection');
    output.rows = 12;
    output.emit('resize');
    await waitFor(()=>current().includes('> @a5.txt'),'selected item on resize');
    input.send('\t');
    await waitFor(()=>current().includes('> 👩‍💻 a5.txt'),'selected completion applied');
    input.send('\x15e\u0301\x7f');
    assert.doesNotMatch(current(),/e\u0301|> e/);
    input.send('/exit\r');
    assert.equal(await running,0);
  } finally { input.send('\x03'); }
});

test('compact live approval pages preview without consenting; deny still works', async () => {
  const ws=makeTempDir('jjh-tui-compact-approval-');
  const script=join(ws,'script.json'), session=join(ws,'s.jsonl');
  writeFileSync(script,JSON.stringify([
    {kind:'stream',toolCalls:[{id:'w1',name:'fs_write',argsRaw:JSON.stringify({path:'a-long-document-file.txt',content:'first preview line\nsecond preview line\nthird preview line'})}]},
    {kind:'stream',text:'finished approval test'},
  ]));
  const input=new FakeInput(), output=new FakeOutput(30,8);
  const current=()=>plain(output.chunks.at(-1)??'');
  const running=main(['tui','--provider','mock','--script',script,'--workspace',ws,'--session',session],{stdin:input,stdout:output,stderr:{write(){}}});
  try {
    await waitFor(()=>output.chunks.length>0,'first frame');
    input.send('preview\r');
    await waitFor(()=>current().includes('[y] once')&&current().includes('[n] deny'),'approval choices');
    const first=current();
    input.send('v');
    await waitFor(()=>current()!==first&&current().includes('[y] once'),'next preview page');
    assert.match(current(),/\[n\] deny/);
    assert.equal(existsSync(join(ws,'a-long-document-file.txt')),false);
    input.send('n');
    await waitFor(()=>output.text().includes('finished approval test'),'turn after denial');
    assert.equal(existsSync(join(ws,'a-long-document-file.txt')),false);
    input.send('/exit\r');
    assert.equal(await running,0);
  } finally { input.send('\x03'); }
});

test('tui keys: Enter completes, history is not trapped, line editing, Ctrl+C clears the draft', async () => {
  const ws = makeTempDir('jjh-tui-keys-');
  const runtime = createRuntime({ provider: 'mock', workspaceRoot: ws, sessionPath: join(ws, 's.jsonl') });
  const sent = [];
  runtime.run = async ({ text }) => {
    sent.push(text);
    return { ok: true, stopReason: 'completed' };
  };
  const input = new FakeInput();
  const output = new FakeOutput(100, 28);
  const running = runTui({ options: { provider: 'mock' }, opts: {}, io: { stdin: input, stdout: output }, runtime });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const tick = async (keys) => {
    input.send(keys);
    await settle();
  };

  await tick('/he');
  await tick('\r'); // accepts "/help " without sending
  await tick('\r');
  await tick('first\r');
  await tick('/session\r');
  await tick('\x1b[A'); // recalls /session
  await tick('\x1b[A'); // keeps walking back instead of moving inside a popup
  await tick('\r');
  assert.deepEqual(sent, ['first', 'first']);

  await tick('one');
  await tick('\x1b[13;2u');
  await tick('two');
  await tick('\x01X'); // Ctrl+A goes to the start of the current line only
  await tick('\r');
  assert.equal(sent.at(-1), 'one\nXtwo');

  await tick('draft');
  await tick('\x03'); // clears, does not exit
  await tick('after\r');
  assert.equal(sent.at(-1), 'after');

  await tick('\x03');
  assert.equal(await running, 0);
});
