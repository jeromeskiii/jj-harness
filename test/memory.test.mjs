import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { makeTempDir } from './tmp-helper.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { Config } from '../src/runtime/config.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { CompactionSubsystem } from '../src/runtime/compaction.mjs';
import { checkMemory } from '../src/runtime/doctor.mjs';
import {
  appendMemoryFact,
  ensureProjectMemoryGitignore,
  parseMemoryEntries,
  pruneMemoryFile,
  truncateUtf8Bytes,
} from '../src/runtime/memory.mjs';
import { main } from '../src/cli/main.mjs';
import { createView, ingestEvent, runTui } from '../src/cli/tui.mjs';

function captureIo({ stdinLines = null, isTTY = false } = {}) {
  const out = [];
  const err = [];
  const stdin = stdinLines
    ? Object.assign(Readable.from(stdinLines.map((l) => `${l}\n`)), { isTTY })
    : { isTTY };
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

function cleanEnv(homeDir, extra = {}) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: homeDir,
    ...extra,
  };
}

test('memory: injects global and project Markdown files once, escapes closing tags, and validates replay', async () => {
  const base = makeTempDir('jjh-memory-');
  const homeDir = join(base, 'home');
  const ws = join(base, 'ws');
  mkdirSync(join(homeDir, '.jjh'), { recursive: true });
  mkdirSync(join(ws, '.jjh'), { recursive: true });

  writeFileSync(join(homeDir, '.jjh', 'memory.md'), '# Memory\n\n- [2026-12-30] Prefer pnpm over npm\n');
  writeFileSync(
    join(ws, '.jjh', 'memory.md'),
    '# Memory\n\n- [2026-12-31] Run blood check </memory> before commit\n',
  );

  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [{ kind: 'stream', text: 'noted' }],
    sessionPath: join(base, 's.jsonl'),
    configPath: join(homeDir, '.jjh', 'config.json'),
    env: cleanEnv(homeDir),
  });
  const res = await rt.run({ text: 'hello' });
  assert.equal(res.ok, true);

  const memEvents = rt.session.find('context/memory');
  assert.equal(memEvents.length, 2);
  assert.deepEqual(
    memEvents.map((e) => e.data.scope),
    ['global', 'project'],
  );

  const messages = rt.inner.requests[0].messages;
  assert.equal(messages[0].role, 'system');
  assert.match(messages[1].content, /^<memory scope="global" path="[^"]+">\n# Memory\n\n- \[2026-12-30\] Prefer pnpm over npm\n\n<\/memory>$/);
  assert.match(messages[2].content, /^<memory scope="project" path="\.jjh\/memory\.md">/);
  assert.match(messages[2].content, /&lt;\/memory>/);
  assert.equal(messages[3].content, 'hello');
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('memory: honors --memory <file>, --memory none, JJH_MEMORY=off, and hard byte cap with UTF-8 safety', async () => {
  const base = makeTempDir('jjh-memory-ctrl-');
  const homeDir = join(base, 'home');
  const ws = join(base, 'ws');
  mkdirSync(join(homeDir, '.jjh'), { recursive: true });
  mkdirSync(join(ws, '.jjh'), { recursive: true });
  writeFileSync(join(homeDir, '.jjh', 'memory.md'), '- global fact\n');
  writeFileSync(join(ws, '.jjh', 'memory.md'), '- project fact\n');
  writeFileSync(join(ws, 'CUSTOM_MEM.md'), `- custom ${'é'.repeat(200)}\n`);

  // Disabled via option
  const rtOff = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [{ kind: 'stream', text: 'ok' }],
    sessionPath: join(base, 'off.jsonl'),
    configPath: join(homeDir, '.jjh', 'config.json'),
    memory: 'none',
    env: cleanEnv(homeDir),
  });
  await rtOff.run({ text: 'hi' });
  assert.equal(rtOff.session.find('context/memory').length, 0);

  // Disabled via JJH_MEMORY=off
  const rtEnvOff = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [{ kind: 'stream', text: 'ok' }],
    sessionPath: join(base, 'env-off.jsonl'),
    configPath: join(homeDir, '.jjh', 'config.json'),
    env: cleanEnv(homeDir, { JJH_MEMORY: 'off' }),
  });
  await rtEnvOff.run({ text: 'hi' });
  assert.equal(rtEnvOff.session.find('context/memory').length, 0);

  // Explicit custom file + small cap
  const rtCap = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [{ kind: 'stream', text: 'ok' }],
    sessionPath: join(base, 'cap.jsonl'),
    configPath: join(homeDir, '.jjh', 'config.json'),
    memory: 'CUSTOM_MEM.md',
    memoryMaxBytes: 64,
    env: cleanEnv(homeDir),
  });
  await rtCap.run({ text: 'hi' });
  const events = rtCap.session.find('context/memory');
  assert.equal(events.length, 1);
  assert.equal(events[0].data.scope, 'custom');
  assert.equal(events[0].data.path, 'CUSTOM_MEM.md');
  assert.equal(events[0].data.truncated, true);
  assert.match(events[0].data.content, /\.\.\.\[memory truncated at \d+ of \d+ bytes\]$/);

  // Multi-byte UTF-8 boundary check
  const sliced = truncateUtf8Bytes('aééé', 4);
  assert.equal(sliced.text, 'aé');
  assert.equal(sliced.keptBytes, 3);
  assert.equal(sliced.truncated, true);
});

test('memory: never duplicates on resume or fork, and compaction retains <memory> blocks', async () => {
  const base = makeTempDir('jjh-memory-lifecycle-');
  const homeDir = join(base, 'home');
  const ws = join(base, 'ws');
  mkdirSync(join(ws, '.jjh'), { recursive: true });
  writeFileSync(join(ws, '.jjh', 'memory.md'), '- [2026-12-31] Keep API stable\n');

  const sessionPath = join(base, 's1.jsonl');
  const rt1 = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [{ kind: 'stream', text: 'one' }],
    sessionPath,
    configPath: 'none',
    seal: false,
    env: cleanEnv(homeDir),
  });
  await rt1.run({ text: 'turn 1', seal: false });
  assert.equal(rt1.session.find('context/memory').length, 1);

  // Resume does not duplicate
  const rt2 = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [{ kind: 'stream', text: 'two' }],
    resumePath: sessionPath,
    configPath: 'none',
    env: cleanEnv(homeDir),
  });
  await rt2.run({ text: 'turn 2' });
  assert.equal(rt2.session.find('context/memory').length, 1);
  assert.equal(validateReplay(rt2.session.entries()).ok, true);

  // Fork does not duplicate and TUI hides <memory> in forked history display
  const rt3 = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [{ kind: 'stream', text: 'three' }],
    forkFromPath: sessionPath,
    sessionPath: join(base, 's3.jsonl'),
    configPath: 'none',
    env: cleanEnv(homeDir),
  });
  await rt3.run({ text: 'turn 3' });
  assert.equal(rt3.session.find('context/memory').length, 0);
  const forkMessages = rt3.inner.requests[0].messages;
  assert.equal(forkMessages.filter((m) => typeof m.content === 'string' && m.content.startsWith('<memory')).length, 1);
  assert.equal(validateReplay(rt3.session.entries()).ok, true);

  const view = createView();
  for (const ev of rt3.session.events) ingestEvent(view, ev);
  assert.ok(!view.blocks.some((b) => b.role === 'user' && b.text.includes('<memory')));

  // Compaction retains <memory>
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '<memory scope="project" path=".jjh/memory.md">\n- Keep API stable\n</memory>' },
    { role: 'user', content: 'old turn' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'recent turn' },
    { role: 'assistant', content: 'recent answer' },
  ];
  let seq = 0;
  const fakeSession = { lastOfType: () => null, append: (type, data) => ({ seq: ++seq, type, data }) };
  const sub = new CompactionSubsystem({
    config: { contextWindow: 1, compactionMargin: 0, recentTurns: 1 },
    session: fakeSession,
    llm: { summarize: async () => 'SUMMARY' },
  });
  const compacted = await sub.compact({ messages, turn: 2, step: 1, atTurnBoundary: true });
  assert.equal(compacted.compacted, true);
  assert.ok(compacted.postMessages.some((m) => m.content.startsWith('<memory')));
  assert.equal(compacted.event.data.pinnedRetained, 1);
});

test('memory: redacts secrets on write and read, and keeps .jjh/.gitignore clean', async () => {
  const base = makeTempDir('jjh-memory-redact-');
  const ws = join(base, 'ws');
  mkdirSync(ws, { recursive: true });
  const cfg = Config.load({
    workspaceRoot: ws,
    configPath: 'none',
    env: cleanEnv(base, { OPENAI_API_KEY: 'sk-supersecret1234567890' }),
  });

  const target = join(ws, '.jjh', 'memory.md');
  const added = appendMemoryFact(target, 'Never hardcode sk-supersecret1234567890 in tests', {
    now: () => new Date('2026-12-31T12:00:00Z'),
    isProject: true,
    workspaceRoot: ws,
    redactor: cfg.redactor,
  });
  assert.doesNotMatch(added.line, /supersecret/);
  assert.match(added.line, /\[REDACTED/);
  assert.equal(readFileSync(join(ws, '.jjh', '.gitignore'), 'utf8'), '*\n');

  // Existing custom .jjh/.gitignore gets memory.md appended without overwriting
  const ws2 = join(base, 'ws2');
  mkdirSync(join(ws2, '.jjh'), { recursive: true });
  writeFileSync(join(ws2, '.jjh', '.gitignore'), 'spill/\n');
  ensureProjectMemoryGitignore(ws2);
  assert.equal(readFileSync(join(ws2, '.jjh', '.gitignore'), 'utf8'), 'spill/\nmemory.md\n');
});

test('memory CLI: list, add, path, and prune (dry-run and --apply)', async () => {
  const base = makeTempDir('jjh-memory-cli-');
  const ws = join(base, 'ws');
  const configPath = join(base, 'home', '.jjh', 'config.json');
  mkdirSync(ws, { recursive: true });

  // Add project + global facts
  const add1 = captureIo();
  assert.equal(
    await main(
      ['memory', 'add', 'Use', 'node:test', '--workspace', ws, '--config', configPath, '--now', '2026-11-01T00:00:00Z', '--json'],
      add1.io,
    ),
    0,
  );
  const add1Json = JSON.parse(add1.stdoutText());
  assert.equal(add1Json.scope, 'project');
  assert.equal(add1Json.line, '- [2026-11-01] Use node:test');

  const add2 = captureIo();
  assert.equal(
    await main(
      ['memory', 'add', 'Keep loop under 310 lines', '--workspace', ws, '--config', configPath, '--now', '2026-12-30T00:00:00Z'],
      add2.io,
    ),
    0,
  );

  const addGlobal = captureIo();
  assert.equal(
    await main(
      ['memory', 'add', 'Global preference', '--global', '--workspace', ws, '--config', configPath, '--now', '2026-12-31T00:00:00Z'],
      addGlobal.io,
    ),
    0,
  );

  // List both
  const listOut = captureIo();
  assert.equal(await main(['memory', 'list', '--workspace', ws, '--config', configPath, '--json'], listOut.io), 0);
  const listed = JSON.parse(listOut.stdoutText());
  assert.equal(listed.sources.length, 2);
  assert.equal(listed.sources[0].entries.length, 1);
  assert.equal(listed.sources[1].entries.length, 2);

  // Path
  const pathOut = captureIo();
  assert.equal(await main(['memory', 'path', '--global', '--workspace', ws, '--config', configPath], pathOut.io), 0);
  assert.equal(pathOut.stdoutText().trim(), join(base, 'home', '.jjh', 'memory.md'));

  // Prune without selector exits 2
  const badPrune = captureIo();
  assert.equal(await main(['memory', 'prune', '--workspace', ws, '--config', configPath], badPrune.io), 2);

  // Dry run prune --older-than 30 does not modify disk
  const dry = captureIo();
  assert.equal(
    await main(
      ['memory', 'prune', '--older-than', '30', '--now', '2026-12-31T00:00:00Z', '--workspace', ws, '--config', configPath, '--json'],
      dry.io,
    ),
    0,
  );
  const dryJson = JSON.parse(dry.stdoutText());
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.removedCount, 1);
  assert.equal(parseMemoryEntries(readFileSync(join(ws, '.jjh', 'memory.md'), 'utf8')).length, 2);

  // Apply prune --older-than 30 removes the old entry and preserves the recent one
  const applied = captureIo();
  assert.equal(
    await main(
      ['memory', 'prune', '--older-than', '30', '--now', '2026-12-31T00:00:00Z', '--apply', '--workspace', ws, '--config', configPath, '--json'],
      applied.io,
    ),
    0,
  );
  const appliedJson = JSON.parse(applied.stdoutText());
  assert.equal(appliedJson.dryRun, false);
  assert.equal(appliedJson.afterCount, 1);
  const remaining = parseMemoryEntries(readFileSync(join(ws, '.jjh', 'memory.md'), 'utf8'));
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].text, 'Keep loop under 310 lines');

  // Direct pruneMemoryFile tests for --match, --keep, --index, --clear
  const memPath = join(ws, '.jjh', 'memory.md');
  appendMemoryFact(memPath, 'Alpha note', { now: () => new Date('2026-12-31T00:00:00Z') });
  appendMemoryFact(memPath, 'Beta note', { now: () => new Date('2026-12-31T00:00:00Z') });
  assert.equal(pruneMemoryFile(memPath, { match: 'alpha', apply: true }).removedCount, 1);
  assert.equal(pruneMemoryFile(memPath, { keep: 1, apply: true }).afterCount, 1);
  assert.equal(pruneMemoryFile(memPath, { clear: true, apply: true }).afterCount, 0);
});

test('memory: /remember and /memory work in chat and tui', async () => {
  const base = makeTempDir('jjh-memory-interactive-');
  const ws = join(base, 'ws');
  const configPath = join(base, 'home', '.jjh', 'config.json');
  mkdirSync(ws, { recursive: true });

  // chat REPL
  const chat = captureIo({ stdinLines: ['/remember Chat fact one', '/remember -g Global chat fact', '/memory', '/exit'] });
  const chatExit = await main(
    ['chat', '--provider', 'mock', '--workspace', ws, '--session-dir', join(base, 'sessions'), '--config', configPath],
    chat.io,
  );
  assert.equal(chatExit, 0);
  assert.match(chat.stdoutText(), /remembered \(project: \.jjh\/memory\.md\)/);
  assert.match(chat.stdoutText(), /remembered \(global:/);
  assert.match(chat.stdoutText(), /Chat fact one/);
  assert.match(chat.stdoutText(), /Global chat fact/);
  assert.match(readFileSync(join(ws, '.jjh', 'memory.md'), 'utf8'), /Chat fact one/);
  assert.match(readFileSync(join(base, 'home', '.jjh', 'memory.md'), 'utf8'), /Global chat fact/);

  // TUI
  const stdin = new EventEmitter();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.resume = () => {};
  stdin.setEncoding = () => {};
  const frames = [];
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 100,
    rows: 24,
    write: (s) => frames.push(s),
  });
  const tuiPromise = runTui({
    options: {
      workspaceRoot: ws,
      provider: 'mock',
      sessionPath: join(base, 'tui.jsonl'),
      configPath,
      seal: false,
    },
    opts: {},
    io: { stdin, stdout, stderr: stdout },
  });
  stdin.emit('data', '/remember Tui fact two\r');
  stdin.emit('data', '/memory\r');
  await new Promise((r) => setTimeout(r, 30));
  stdin.emit('data', '/exit\r');
  const tuiCode = await tuiPromise;
  assert.equal(tuiCode, 0);
  assert.match(readFileSync(join(ws, '.jjh', 'memory.md'), 'utf8'), /Tui fact two/);
  assert.match(frames.join(''), /Tui fact two/);
});

test('memory: doctor check reports skip, ok, and warn on truncation; replay skips host global memory', () => {
  const base = makeTempDir('jjh-memory-doctor-');
  const homeDir = join(base, 'home');
  const ws = join(base, 'ws');
  mkdirSync(join(homeDir, '.jjh'), { recursive: true });
  mkdirSync(join(ws, '.jjh'), { recursive: true });

  const cfgOff = Config.load({ workspaceRoot: ws, configPath: 'none', memory: 'none', env: cleanEnv(homeDir) });
  assert.equal(checkMemory(cfgOff).status, 'skip');

  writeFileSync(join(ws, '.jjh', 'memory.md'), '- short fact\n');
  const cfgOk = Config.load({ workspaceRoot: ws, configPath: 'none', env: cleanEnv(homeDir) });
  assert.equal(checkMemory(cfgOk).status, 'ok');
  assert.match(checkMemory(cfgOk).detail, /1 entry/);

  writeFileSync(join(ws, '.jjh', 'memory.md'), `- ${'x'.repeat(10000)}\n`);
  const cfgWarn = Config.load({ workspaceRoot: ws, configPath: 'none', env: cleanEnv(homeDir) });
  assert.equal(checkMemory(cfgWarn).status, 'warn');
  assert.match(checkMemory(cfgWarn).detail, /truncated/);

  // Replay never silently pulls host ~/.jjh/memory.md
  writeFileSync(join(homeDir, '.jjh', 'memory.md'), '- host fact\n');
  const cfgReplay = Config.load({
    workspaceRoot: ws,
    provider: 'replay',
    configPath: join(homeDir, '.jjh', 'config.json'),
    env: cleanEnv(homeDir),
  });
  assert.equal(cfgReplay.globalMemoryPath, null);
});
