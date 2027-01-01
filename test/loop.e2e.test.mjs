import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './tmp-helper.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';

import { fileURLToPath } from 'node:url';

import { main, redactText } from '../src/cli/main.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { deriveMessages, validateReplay } from '../src/session/derive.mjs';
import { findDanglingToolCalls } from '../src/session/repair.mjs';
import { CLEARED_TOOL_RESULT, CompactionSubsystem } from '../src/runtime/compaction.mjs';
import { Config } from '../src/runtime/config.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = join(ROOT, 'fixtures', 'week1-hello.jsonl');
const JJ_BIN = process.env.JJH_JJ_BIN || 'jj';
const HAS_JJ = spawnSync(JJ_BIN, ['--version']).status === 0;

function tempWs(prefix = 'jjh-e2e-') {
  return makeTempDir(prefix);
}

function scriptedStdin(lines) {
  let i = 0;
  const stdin = new Readable({
    read() {
      if (i >= lines.length) {
        this.push(null);
        return;
      }
      this.push(lines[i++]);
    },
  });
  stdin.isTTY = false;
  return stdin;
}

function captureIo() {
  const out = [];
  const err = [];
  return {
    io: {
      stdout: { write: (s) => out.push(s) },
      stderr: { write: (s) => err.push(s) },
      stdin: { isTTY: false },
    },
    out,
    err,
    stdoutText: () => out.join(''),
    stderrText: () => err.join(''),
  };
}

test('Week 1 acceptance: recorded session replays deterministically and validator fails on perturbation', async () => {
  const ws1 = tempWs();
  const ws2 = tempWs();
  const s1 = join(ws1, 'session.jsonl');
  const s2 = join(ws2, 'session.jsonl');
  const cap1 = captureIo();
  const exit1 = await main(
    ['replay', '--fixture', FIXTURE, '--workspace', ws1, '--yes', '--json', '--session', s1],
    cap1.io,
  );
  assert.equal(exit1, 0, cap1.stderrText());
  const final1 = JSON.parse(cap1.out.join('').trim().split('\n').at(-1));
  assert.equal(final1.type, 'final');
  assert.equal(final1.ok, true);
  assert.equal(final1.validationOk, true);
  assert.equal(final1.text, 'Done: hello.txt contains hello world.');
  assert.equal(readFileSync(join(ws1, 'hello.txt'), 'utf8'), 'hello world\n');

  const cap2 = captureIo();
  const exit2 = await main(
    ['replay', '--fixture', FIXTURE, '--workspace', ws2, '--yes', '--json', '--session', s2],
    cap2.io,
  );
  assert.equal(exit2, 0, cap2.stderrText());
  const entries1 = readFileSync(s1, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const entries2 = readFileSync(s2, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(
    entries1.filter((e) => e.type === 'llm/request').map((e) => e.data.payloadHash),
    entries2.filter((e) => e.type === 'llm/request').map((e) => e.data.payloadHash),
  );
  assert.deepEqual(deriveMessages(entries1), deriveMessages(entries2));
  assert.equal(validateReplay(entries1).ok, true);

  // CLI validate passes then fails on a perturbed tool result body.
  const cap3 = captureIo();
  assert.equal(await main(['validate', s1, '--json'], cap3.io), 0);
  const tampered = JSON.parse(JSON.stringify(entries1));
  tampered.find((e) => e.type === 'tool/result').data.content = tampered.find((e) => e.type === 'tool/result').data.content.replace('hello', 'PERTURBED');
  const tamperedPath = join(ws1, 'tampered.jsonl');
  writeFileSync(tamperedPath, tampered.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const cap4 = captureIo();
  assert.equal(await main(['validate', tamperedPath, '--json'], cap4.io), 1);
  const report = JSON.parse(cap4.stdoutText());
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => e.message.includes('payload fingerprint mismatch')));
});

test('D4: --json NDJSON is bounded, strict exit codes, and every side effect is in the log', async () => {
  const ws = tempWs();
  const session = join(ws, 's.jsonl');
  const cap = captureIo();
  const exit = await main(
    ['replay', '--fixture', FIXTURE, '--workspace', ws, '--yes', '--json', '--session', session],
    cap.io,
  );
  assert.equal(exit, 0);
  const lines = cap.out.join('').trim().split('\n');
  for (const line of lines) {
    assert.ok(line.length <= 16384, `bounded NDJSON line, got ${line.length}`);
    JSON.parse(line); // every line valid JSON
  }
  const types = lines.map((l) => JSON.parse(l).type);
  assert.ok(types.includes('tool/call'));
  assert.ok(types.includes('tool/result'));
  assert.ok(types.includes('final'));

  const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const sessionEvents = entries.slice(1);
  assert.equal(sessionEvents.filter((e) => e.type === 'tool/call').length, 2);
  assert.equal(sessionEvents.filter((e) => e.type === 'tool/result').length, 2);
  assert.ok(sessionEvents.some((e) => e.type === 'fs/write' && e.data.path === 'hello.txt'));
  assert.ok(sessionEvents.some((e) => e.type === 'permission/grant'));
  assert.ok(sessionEvents.some((e) => e.type === 'permission/decision'));
  assert.equal(findDanglingToolCalls(entries).length, 0);
  assert.equal(validateReplay(entries).ok, true);

  // usage errors exit 2
  const capUsage = captureIo();
  assert.equal(await main(['run', '--provider', 'mock', '--workspace', ws], capUsage.io), 2);
  // unknown command exits 2
  const capUnknown = captureIo();
  assert.equal(await main(['bogus'], capUnknown.io), 2);
  // runtime/fixture mismatch exits 1 with error NDJSON
  const brokenFixture = join(ws, 'broken.jsonl');
  const fxLines = readFileSync(FIXTURE, 'utf8').trim().split('\n');
  const header = JSON.parse(fxLines[0]);
  header.promptTemplateVersion = 'old-template';
  writeFileSync(brokenFixture, [JSON.stringify(header), ...fxLines.slice(1)].join('\n') + '\n');
  const capBroken = captureIo();
  const brokenExit = await main(
    ['replay', '--fixture', brokenFixture, '--workspace', tempWs(), '--yes', '--json', '--session', join(tempWs(), 's.jsonl')],
    capBroken.io,
  );
  assert.equal(brokenExit, 1);
  assert.match(capBroken.stdoutText(), /FIXTURE_TEMPLATE_MISMATCH/);
});

test('FIND-1: non-TTY CLI denies process tools cleanly without stdin TypeError', async () => {
  const ws = tempWs('jjh-find1-');
  const script = join(ws, 'script.json');
  writeFileSync(
    script,
    JSON.stringify([
      {
        kind: 'stream',
        toolCalls: [
          {
            id: 'p1',
            name: 'process_exec',
            argsRaw: JSON.stringify({ argv: [process.execPath, '-e', 'process.stdout.write("x")'], cwd: '.' }),
          },
        ],
      },
      { kind: 'stream', text: 'denied path done' },
    ]),
  );
  const session = join(ws, 's.jsonl');
  const cap = captureIo();
  const exit = await main(
    [
      'run',
      'try process',
      '--provider',
      'mock',
      '--script',
      script,
      '--workspace',
      ws,
      '--session',
      session,
      '--exec-allowlist',
      process.execPath,
      '--json',
    ],
    cap.io,
  );
  assert.equal(exit, 0, cap.stderrText());
  const log = readFileSync(session, 'utf8');
  assert.doesNotMatch(log, /PERMISSION_CHECK_FAILED/);
  assert.doesNotMatch(log, /reading 'stdin'/);
  assert.match(log, /PERMISSION_DENIED|prompt_denied/);
  const decisions = log
    .split('\n')
    .filter((l) => l.includes('"type":"permission/decision"'))
    .map((l) => JSON.parse(l));
  assert.ok(decisions.some((e) => e.data.decision === 'deny' && e.data.reason === 'prompt_denied'));
});

test('Week 2 acceptance: agent edits files through confined tools; replay validates', async () => {
  const ws = tempWs();
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    configPath: 'none',
    script: [
      { kind: 'stream', toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'dir/a.txt', content: 'hello' }) }] },
      { kind: 'stream', toolCalls: [{ id: 'g1', name: 'fs_glob', argsRaw: JSON.stringify({ pattern: '**/*.txt' }) }] },
      { kind: 'stream', text: 'done' },
    ],
    sessionPath: join(ws, 's.jsonl'),
    approvalPrompt: async () => 'allow_tool',
  });
  const res = await rt.run({ text: 'write then glob' });
  assert.equal(res.ok, true);
  assert.equal(readFileSync(join(ws, 'dir/a.txt'), 'utf8'), 'hello');
  const globResult = rt.session.find('tool/result')[1];
  assert.match(globResult.data.content, /dir\/a\.txt/);
  assert.equal(rt.session.find('fs/write').some((e) => e.data.path === 'dir/a.txt'), true);
  assert.equal(rt.session.find('worktree/mutation').some((e) => e.data.path === 'dir/a.txt'), true);
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('Week 3 P2: compaction keeps recent turns + pinned files, carries snapshot, logs model summary', async () => {
  const ws = tempWs();
  writeFileSync(join(ws, 'pin.txt'), 'PINNED CONTENT');
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    configPath: 'none',
    script: [
      { kind: 'stream', text: 'answer to turn one' },
      { kind: 'summarize', summary: 'MODEL SUMMARY: turn one was about files.' },
      { kind: 'stream', text: 'answer to turn two' },
    ],
    sessionPath: join(ws, 's.jsonl'),
    pinnedFiles: ['pin.txt'],
    contextWindow: 20,
    compactionMargin: 5,
    recentTurns: 1,
  });
  await rt.run({ text: 'user one question', seal: false });
  const second = await rt.run({ text: 'user two question', seal: false });
  assert.equal(second.ok, true);
  const compactions = rt.session.find('compaction');
  assert.equal(compactions.length, 1);
  const c = compactions[0].data;
  assert.equal(c.trigger, 'threshold');
  assert.equal(c.atTurnBoundary, true);
  assert.equal(c.summary, 'MODEL SUMMARY: turn one was about files.');
  assert.equal(c.pinnedRetained, 1);
  assert.ok(Array.isArray(c.postMessages));
  assert.equal(typeof c.preMessagesHash, 'string');
  assert.equal(typeof c.postMessagesHash, 'string');
  const derived = deriveMessages(rt.session.entries());
  assert.ok(derived.some((m) => String(m.content).includes('<compaction_summary>')));
  assert.ok(derived.some((m) => String(m.content).includes('<pinned_file path="pin.txt">')));
  assert.ok(derived.some((m) => String(m.content).includes('user two question')));
  assert.ok(!derived.some((m) => String(m.content).includes('user one question')));
  assert.ok(derived.some((m) => String(m.content).includes('answer to turn two')));
  assert.equal(validateReplay(rt.session.entries()).ok, true);

  // Pending open tool_use is never compacted across.
  let seq = 0;
  const fakeSession = {
    lastOfType: () => null,
    append: (type, data) => ({ seq: ++seq, type, data }),
  };
  const sub = new CompactionSubsystem({
    config: { contextWindow: 1, compactionMargin: 0, recentTurns: 1 },
    session: fakeSession,
    llm: { summarize: async () => 'SUMMARY' },
  });
  const pendingAssistant = {
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'pending-1', name: 'process_exec', argsRaw: '{"argv":["node"]}' }],
  };
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old turn' },
    pendingAssistant,
    { role: 'assistant', content: 'more old' },
    { role: 'user', content: 'recent turn' },
  ];
  const res = await sub.compact({ messages, turn: 2, step: 1, atTurnBoundary: true });
  assert.equal(res.compacted, true);
  assert.ok(res.postMessages.includes(pendingAssistant), 'pending tool_use pair kept verbatim');
  assert.ok(res.postMessages.some((m) => m.content === 'recent turn'));
  assert.ok(!res.postMessages.some((m) => m.content === 'old turn'));
});

test('P2 microcompact: threshold clears old tool results first, skipping the model summary', async () => {
  const ws = tempWs();
  writeFileSync(join(ws, 'big.txt'), 'A'.repeat(6000));
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    configPath: 'none',
    script: [
      { kind: 'stream', toolCalls: [{ id: 'r1', name: 'fs_read', argsRaw: JSON.stringify({ path: 'big.txt' }) }] },
      { kind: 'stream', text: 'first answer' },
      // No summarize entry: if elision were not enough the run would fail FIXTURE_EXHAUSTED.
      { kind: 'stream', text: 'second answer' },
    ],
    sessionPath: join(ws, 's.jsonl'),
    contextWindow: 500,
    compactionMargin: 100,
    recentTurns: 1,
  });
  assert.equal((await rt.run({ text: 'read the big file', seal: false })).ok, true);
  const second = await rt.run({ text: 'follow up', seal: false });
  assert.equal(second.ok, true);
  assert.equal(second.text, 'second answer');
  const compactions = rt.session.find('compaction');
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0].data.mode, 'elide');
  assert.equal(compactions[0].data.summary, null);
  assert.deepEqual(compactions[0].data.elidedCallIds, ['r1']);
  const derived = deriveMessages(rt.session.entries());
  assert.equal(derived.find((m) => m.role === 'tool').content, CLEARED_TOOL_RESULT);
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('Week 3 acceptance: process killed mid-tool; session resumes cleanly with synthesized aborted result', async () => {
  const ws = tempWs();
  const sessionPath = join(ws, 'session.jsonl');
  const scriptFile = join(ws, 'script.json');
  writeFileSync(
    scriptFile,
    JSON.stringify([
      {
        kind: 'stream',
        toolCalls: [{ id: 'slow1', name: 'process_exec', argsRaw: JSON.stringify({ argv: ['node', '-e', 'setTimeout(()=>{}, 1200)'] }) }],
      },
      { kind: 'stream', text: 'should not happen before kill' },
    ]),
  );
  const child = spawn(
    process.execPath,
    ['src/cli/main.mjs', 'run', '--provider', 'mock', '--script', scriptFile, '--workspace', ws, '--session', sessionPath, '--prompt', 'run slow tool', '--yes', '--json'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const waitFor = async (predicate, timeoutMs = 4000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };
  const sawCall = await waitFor(() => {
    try {
      return readFileSync(sessionPath, 'utf8').includes('"name":"process_exec"');
    } catch {
      return false;
    }
  });
  assert.equal(sawCall, true, 'session should log tool/call before kill');
  await new Promise((r) => setTimeout(r, 120));
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('close', resolve));
  const before = readFileSync(sessionPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(findDanglingToolCalls(before).length, 1);
  assert.ok(before.some((e) => e.type === 'tool/call' && e.data.toolCallId === 'slow1'));

  const resumeScript = join(ws, 'resume.json');
  writeFileSync(resumeScript, JSON.stringify([{ kind: 'stream', text: 'resumed-ok' }]));
  const cap = captureIo();
  const exit = await main(
    ['run', '--resume', sessionPath, '--provider', 'mock', '--script', resumeScript, '--prompt', 'continue', '--workspace', ws, '--yes', '--json'],
    cap.io,
  );
  assert.equal(exit, 0, cap.stderrText() + cap.stdoutText());
  const final = JSON.parse(cap.out.join('').trim().split('\n').at(-1));
  assert.equal(final.ok, true);
  assert.equal(final.text, 'resumed-ok');
  const after = readFileSync(sessionPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(findDanglingToolCalls(after).length, 0);
  assert.ok(after.some((e) => e.type === 'tool/result' && e.data.toolCallId === 'slow1' && e.data.synthesized === true && e.data.aborted === true));
  assert.ok(after.some((e) => e.type === 'session/recovered'));
  assert.equal(validateReplay(after).ok, true);
});

test('D3 beforeStop: stopping is a decision — post-edit verification continuation injects delta in beforeStep', async () => {
  const ws = tempWs();
  const verifyScript = "const fs=require('node:fs');const p='verify-count';let n=fs.existsSync(p)?+fs.readFileSync(p,'utf8'):0;fs.writeFileSync(p,String(n+1));process.exit(n===0?1:0);";
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    configPath: 'none',
    script: [
      { kind: 'stream', toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'out.txt', content: 'x' }) }] },
      { kind: 'stream', text: 'first try' },
      { kind: 'stream', text: 'second try after verification' },
    ],
    sessionPath: join(ws, 's.jsonl'),
    approvalPrompt: async () => 'allow_tool',
    verifyArgv: [process.execPath, '-e', verifyScript],
    maxContinuations: 2,
  });
  const res = await rt.run({ text: 'edit and verify' });
  assert.equal(res.ok, true);
  assert.equal(res.text, 'second try after verification');
  const verify = rt.session.find('verify/result');
  assert.equal(verify.length, 2);
  assert.equal(verify[0].data.ok, false);
  assert.equal(verify[1].data.ok, true);
  const stops = rt.session.find('stop/decision');
  assert.ok(stops.some((e) => e.data.stop === false && e.data.reason === 'verify_failed'));
  assert.ok(stops.some((e) => e.data.stop === true && e.data.reason === 'verified'));
  const delta = rt.session.find('context/delta');
  assert.equal(delta.length, 1);
  assert.match(delta[0].data.text, /Post-edit verification failed/);
  assert.equal(rt.session.lastOfType('turn/end').data.reason, 'verified');
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('a truncated (length) reply never executes its tool calls', async () => {
  const ws = tempWs('jjh-length-tool-');
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    configPath: 'none',
    script: [
      { kind: 'stream', toolCalls: [{ id: 'w', name: 'fs_write', argsRaw: JSON.stringify({ path: 'a.txt', content: 'partial' }) }], finishReason: 'length' },
      { kind: 'stream', text: 'unused' },
    ],
    sessionPath: join(ws, 's.jsonl'),
    approvalPrompt: async () => 'allow_tool',
  });
  const res = await rt.run({ text: 'write' });
  assert.equal(res.stopReason, 'length');
  assert.equal(res.ok, false);
  assert.equal(existsSync(join(ws, 'a.txt')), false, 'truncated tool calls must not execute');
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('jj integration: read-only status/diff auto-approve, checkpoint gates per call, side effects confined', { skip: !HAS_JJ }, async () => {
  const repo = tempWs('jjh-jj-');
  const jj = (args) => spawnSync(JJ_BIN, args, { cwd: repo, encoding: 'utf8' });
  assert.equal(jj(['git', 'init']).status, 0);
  assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
  assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
  writeFileSync(join(repo, 'a.txt'), 'hello jj');
  let prompts = 0;
  const rt = createRuntime({
    workspaceRoot: repo,
    jjBin: JJ_BIN,
    execAllowlist: ['jj'],
    provider: 'mock',
    script: [
      { kind: 'stream', toolCalls: [{ id: 'j1', name: 'jj_status', argsRaw: '{}' }] },
      { kind: 'stream', toolCalls: [{ id: 'j2', name: 'jj_diff', argsRaw: '{}' }] },
      { kind: 'stream', toolCalls: [{ id: 'j3', name: 'jj_checkpoint', argsRaw: JSON.stringify({ message: 'agent checkpoint' }) }] },
      { kind: 'stream', text: 'jj done' },
    ],
    sessionPath: join(repo, 's.jsonl'),
    approvalPrompt: async (req) => {
      prompts++;
      assert.equal(req.tier, 'process');
      return 'allow_once';
    },
  });
  const res = await rt.run({ text: 'inspect jj' });
  assert.equal(res.ok, true);
  const results = rt.session.find('tool/result').map((e) => e.data);
  assert.match(results[0].content, /a\.txt/);
  assert.match(results[1].content, /hello jj/);
  assert.match(results[2].content, /"exitCode":0/);
  assert.equal(prompts, 1, 'only the mutating process tool gated');
  const logOut = jj(['log', '--no-graph', '-T', 'description.first_line() ++ "\\n"']);
  assert.match(logOut.stdout, /agent checkpoint/);
  // jj_status = status + conflicts() revset (2, clean tree); jj_diff = 1; jj_checkpoint = 1.
  assert.equal(rt.session.find('process/exec').length, 4);
  assert.equal(validateReplay(rt.session.entries()).ok, true);
  // The confined child HOME must not live inside the observed workspace: jj status would
  // report the harness's own metadata as a change. (.jjh/spill is by-design tool-result spill.)
  assert.equal(existsSync(join(repo, '.jjh', 'home')), false, 'confined HOME created inside the workspace');
  assert.equal(results[0].content.includes('.jjh'), false, results[0].content);
});

test('D4 CLI: runs when invoked through a symlink (npm bin / npx)', () => {
  const dir = tempWs('jjh-bin-');
  try {
    const link = join(dir, 'jjh');
    symlinkSync(join(ROOT, 'src', 'cli', 'main.mjs'), link);
    const res = spawnSync(process.execPath, [link, '--version'], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    assert.equal(res.stdout.trim(), `jjh ${version}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FS tools e2e: fs_grep + fs_read line range auto-approve; fs_edit gates write and replays cleanly', async () => {
  const ws = tempWs('jjh-fs-tools-');
  try {
    writeFileSync(join(ws, 'app.js'), 'line1\nconst target = "old";\nline3\n');
    let prompts = 0;
    const rt = createRuntime({
      workspaceRoot: ws,
      provider: 'mock',
      script: [
        { kind: 'stream', toolCalls: [{ id: 'g1', name: 'fs_grep', argsRaw: JSON.stringify({ pattern: 'target' }) }] },
        {
          kind: 'stream',
          toolCalls: [{ id: 'r1', name: 'fs_read', argsRaw: JSON.stringify({ path: 'app.js', startLine: 2, endLine: 2 }) }],
        },
        {
          kind: 'stream',
          toolCalls: [
            {
              id: 'e1',
              name: 'fs_edit',
              argsRaw: JSON.stringify({ path: 'app.js', oldText: 'const target = "old";', newText: 'const target = "new";' }),
            },
          ],
        },
        { kind: 'stream', text: 'updated target' },
      ],
      sessionPath: join(ws, 'session.jsonl'),
      approvalPrompt: async (req) => {
        prompts++;
        assert.equal(req.tool, 'fs_edit');
        assert.equal(req.tier, 'write');
        return 'allow_tool';
      },
    });
    const res = await rt.run({ text: 'update target' });
    assert.equal(res.ok, true);
    assert.equal(prompts, 1, 'fs_grep and fs_read auto-approve; only fs_edit prompts');
    assert.equal(readFileSync(join(ws, 'app.js'), 'utf8'), 'line1\nconst target = "new";\nline3\n');
    const results = rt.session.find('tool/result').map((e) => e.data);
    assert.match(results[0].content, /"line":2/);
    assert.match(results[1].content, /"startLine":2/);
    assert.match(results[2].content, /"replacements":1/);
    assert.equal(rt.session.find('fs/write').length, 1);
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('jj snapshot + rollback: failed verification restores working copy via jj op restore', { skip: !HAS_JJ }, async () => {
  const repo = tempWs('jjh-jj-rb-');
  const sessionDir = tempWs('jjh-jj-rb-sess-');
  try {
    const jj = (args) => spawnSync(JJ_BIN, ['--no-pager', '--color=never', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(jj(['git', 'init']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
    writeFileSync(join(repo, 'app.txt'), 'good\n');
    assert.equal(jj(['commit', '-m', 'seed']).status, 0);

    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj', 'node'],
      provider: 'mock',
      script: [
        {
          kind: 'stream',
          toolCalls: [
            { id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'app.txt', content: 'broken\n' }) },
            { id: 'w2', name: 'fs_write', argsRaw: JSON.stringify({ path: 'junk.txt', content: 'temp\n' }) },
          ],
        },
        { kind: 'stream', text: 'first attempt done' },
        { kind: 'stream', text: 'giving up without fix' },
      ],
      sessionPath: join(sessionDir, 'session.jsonl'),
      verifyArgv: [process.execPath, '-e', 'process.exit(1)'],
      maxContinuations: 1,
      rollbackOnVerifyFail: true,
      approvalPrompt: async () => 'allow_tool',
    });
    const res = await rt.run({ text: 'edit and verify' });
    assert.equal(res.ok, true);
    assert.equal(res.stopReason, 'verify_failed_rolled_back');

    const snaps = rt.session.find('jj/snapshot');
    assert.equal(snaps.length, 1);
    assert.match(snaps[0].data.opId, /^[a-zA-Z0-9]+$/);
    const rollbacks = rt.session.find('jj/rollback');
    assert.equal(rollbacks.length, 1);
    assert.equal(rollbacks[0].data.ok, true);
    assert.equal(rollbacks[0].data.opId, snaps[0].data.opId);

    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'good\n');
    assert.equal(existsSync(join(repo, 'junk.txt')), false);
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('jj_log and jj_undo: log is readonly, undo gates per call and rejects flag-like opId', { skip: !HAS_JJ }, async () => {
  const repo = tempWs('jjh-jj-undo-');
  const sessionDir = tempWs('jjh-jj-undo-sess-');
  try {
    const jj = (args) => spawnSync(JJ_BIN, ['--no-pager', '--color=never', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(jj(['git', 'init']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
    writeFileSync(join(repo, 'f.txt'), 'v1\n');
    assert.equal(jj(['commit', '-m', 'seed-commit']).status, 0);
    const opId = jj(['op', 'log', '--no-graph', '-n', '1', '-T', 'id ++ "\\n"']).stdout.trim();
    writeFileSync(join(repo, 'f.txt'), 'v2\n');

    let prompts = 0;
    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj'],
      provider: 'mock',
      script: [
        { kind: 'stream', toolCalls: [{ id: 'l1', name: 'jj_log', argsRaw: JSON.stringify({ limit: 5 }) }] },
        { kind: 'stream', toolCalls: [{ id: 'u0', name: 'jj_undo', argsRaw: JSON.stringify({ opId: '--help' }) }] },
        { kind: 'stream', toolCalls: [{ id: 'u1', name: 'jj_undo', argsRaw: JSON.stringify({ opId }) }] },
        { kind: 'stream', text: 'restored' },
      ],
      sessionPath: join(sessionDir, 'session.jsonl'),
      approvalPrompt: async (req) => {
        prompts++;
        assert.equal(req.tier, 'process');
        return 'allow_once';
      },
    });
    const res = await rt.run({ text: 'inspect and restore' });
    assert.equal(res.ok, true);
    assert.equal(prompts, 2, 'jj_log auto-approved; both jj_undo calls gated');
    const results = rt.session.find('tool/result').map((e) => e.data);
    assert.match(results[0].content, /seed-commit/);
    assert.equal(results[1].isError, true);
    assert.match(results[1].content, /TOOL_SCHEMA_INVALID/);
    assert.equal(results[2].isError, false);
    assert.equal(readFileSync(join(repo, 'f.txt'), 'utf8'), 'v1\n');
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('D4: jjh chat runs multiple mock turns on one session and seals on /exit', async () => {
  const ws = tempWs('jjh-chat-');
  const session = join(ws, 'chat.jsonl');
  const script = join(ws, 'script.json');
  writeFileSync(
    script,
    JSON.stringify([
      { kind: 'stream', text: 'first reply' },
      { kind: 'stream', text: 'second reply' },
    ]),
  );
  const cap = captureIo();
  cap.io.stdin = scriptedStdin(['hello\n', '/help\n', 'again\n', '/exit\n']);
  const exit = await main(
    ['chat', '--provider', 'mock', '--script', script, '--workspace', ws, '--session', session, '--yes', '--json'],
    cap.io,
  );
  assert.equal(exit, 0, cap.stderrText());
  const lines = cap.stdoutText().trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].type, 'session');
  const turns = lines.filter((l) => l.type === 'turn');
  assert.equal(turns.length, 2);
  assert.equal(turns[0].text, 'first reply');
  assert.equal(turns[1].text, 'second reply');
  assert.equal(turns[0].turn, 1);
  assert.equal(turns[1].turn, 2);
  const final = lines.at(-1);
  assert.equal(final.type, 'final');
  assert.equal(final.ok, true);
  assert.equal(final.validationOk, true);
  const entries = readFileSync(session, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(entries.filter((e) => e.type === 'user/input').length, 2);
  assert.equal(entries.at(-1).type, 'session/seal');
  assert.equal(validateReplay(entries).ok, true);

  const capSealed = captureIo();
  capSealed.io.stdin = scriptedStdin(['/exit\n']);
  assert.equal(await main(['chat', '--resume', session, '--workspace', ws, '--provider', 'mock'], capSealed.io), 2);
  assert.match(capSealed.stderrText(), /sealed session/);
});

test('resuming a sealed session is refused and leaves the log byte-identical', async () => {
  const ws = tempWs('jjh-resume-sealed-');
  try {
    const session = join(ws, 'session.jsonl');
    const script = join(ws, 'script.json');
    writeFileSync(script, JSON.stringify([{ kind: 'stream', text: 'first' }, { kind: 'stream', text: 'second' }]));
    const first = captureIo();
    assert.equal(
      await main(['run', 'one', '--provider', 'mock', '--script', script, '--workspace', ws, '--session', session, '--json'], first.io),
      0,
    );
    const before = readFileSync(session, 'utf8');
    assert.equal(JSON.parse(before.trim().split('\n').at(-1)).type, 'session/seal');

    const again = captureIo();
    const exit = await main(
      ['run', 'two', '--provider', 'mock', '--script', script, '--workspace', ws, '--resume', session, '--json'],
      again.io,
    );
    assert.equal(exit, 2);
    assert.match(again.stdoutText(), /sealed session/);
    assert.equal(readFileSync(session, 'utf8'), before, 'refused resume must not touch the log');
    const validate = captureIo();
    assert.equal(await main(['validate', session], validate.io), 0);

    // Library level: the runtime and the log itself also refuse.
    assert.throws(
      () => createRuntime({ workspaceRoot: ws, provider: 'mock', resumePath: session }),
      (err) => err.code === 'SESSION_SEALED',
    );
    assert.equal(readFileSync(session, 'utf8'), before);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('cli: misconfiguration fails fast with exit 2 before any session or request exists', async () => {
  const ws = tempWs('jjh-misconfig-');
  const sessionDir = join(ws, 'sessions');
  try {
    const attempt = async (argv, env = {}) => {
      const cap = captureIo();
      const saved = {};
      for (const [k, v] of Object.entries(env)) {
        saved[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      try {
        return { exit: await main([...argv, '--workspace', ws, '--session-dir', sessionDir, '--json'], cap.io), cap };
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    };
    const noKeys = {
      JJH_API_KEY: undefined,
      JJH_PROVIDER: undefined,
      JJH_CONFIG: 'none',
      OPENAI_API_KEY: undefined,
      ANTHROPIC_API_KEY: undefined,
      VENICE_API_KEY: undefined,
    };

    const noProvider = await attempt(['run', 'summarize'], noKeys);
    assert.equal(noProvider.exit, 2);
    assert.match(noProvider.cap.stdoutText(), /missing --provider/);
    assert.equal((await attempt(['chat'], noKeys)).exit, 2);

    const badProvider = await attempt(['run', 'x', '--provider', 'opeani']);
    assert.equal(badProvider.exit, 2);
    assert.match(badProvider.cap.stdoutText(), /unknown --provider opeani/);

    const typo = await attempt(['run', 'x', '--provider', 'mock', '--workspce', '/tmp/elsewhere']);
    assert.equal(typo.exit, 2);
    assert.match(typo.cap.stdoutText(), /unknown option --workspce/);

    for (const provider of ['openai', 'anthropic', 'venice']) {
      const res = await attempt(['run', 'x', '--provider', provider, '--base-url', 'http://127.0.0.1:9'], noKeys);
      assert.equal(res.exit, 2, provider);
      assert.match(res.cap.stdoutText(), /requires an API key/);
    }
    // anthropic has no default model: a key alone is not enough, and nothing is sent or written.
    const noModel = await attempt(['run', 'x', '--provider', 'anthropic', '--base-url', 'http://127.0.0.1:9'],
      { ANTHROPIC_API_KEY: 'a-real-looking-key', JJH_MODEL: undefined });
    assert.equal(noModel.exit, 2);
    assert.match(noModel.cap.stdoutText(), /requires a model/);
    // A value option with no value must not degrade to `true` (Number(true) === 1, key "true", path TypeError).
    const dangling = [
      [['run', 'x', '--provider', 'mock', '--max-steps'], /--max-steps requires a value/],
      [['run', 'x', '--provider', 'mock', '--max-steps', '--yes'], /--max-steps requires a value/],
      [['run', 'x', '--provider', 'mock', '--max-steps='], /expected number/],
      [['run', 'x', '--provider', 'openai', '--api-key'], /--api-key requires a value/],
      [['run', 'x', '--provider', 'mock', '--session'], /--session requires a value/],
    ];
    for (const [argv, pattern] of dangling) {
      const res = await attempt(argv, noKeys);
      assert.equal(res.exit, 2, argv.join(' '));
      assert.match(res.cap.stdoutText(), pattern, argv.join(' '));
    }
    const emptyFlag = await attempt(['run', 'x', '--provider', 'openai', '--api-key=', '--base-url', 'http://127.0.0.1:9'], noKeys);
    assert.equal(emptyFlag.exit, 2);
    assert.match(emptyFlag.cap.stdoutText(), /requires an API key/);
    // Empty env vars are unset: with every key blank the guard still fires, and a blank JJH_API_KEY
    // does not mask a real OPENAI_API_KEY.
    const blankEnv = await attempt(['run', 'x', '--provider', 'openai', '--base-url', 'http://127.0.0.1:9'],
      { JJH_API_KEY: '', OPENAI_API_KEY: '  ', ANTHROPIC_API_KEY: undefined });
    assert.equal(blankEnv.exit, 2);
    assert.match(blankEnv.cap.stdoutText(), /requires an API key/);
    assert.equal(Config.load({ provider: 'openai', env: { JJH_API_KEY: '', OPENAI_API_KEY: 'real' } }).apiKey, 'real');
    assert.equal(Config.load({ provider: 'anthropic', env: { JJH_API_KEY: ' ', ANTHROPIC_API_KEY: 'real' } }).apiKey, 'real');
    assert.equal(Config.load({ provider: 'venice', env: { JJH_API_KEY: ' ', VENICE_API_KEY: 'real' } }).apiKey, 'real');
    assert.equal(Config.load({ provider: 'venice', env: { OPENAI_API_KEY: 'o-real' } }).apiKey, null, 'venice never reads OPENAI_API_KEY');
    assert.equal(existsSync(sessionDir), false, 'no session file is created for rejected invocations');

    // Empty values must not silently drop verification or widen the allowlist.
    for (const flag of ['--verify-argv', '--exec-allowlist', '--script']) {
      for (const argv of [[flag, ''], [`${flag}=`]]) {
        const res = await attempt(['run', 'x', '--provider', 'mock', ...argv]);
        assert.equal(res.exit, 2, argv.join(' '));
        assert.match(res.cap.stdoutText(), /requires a non-empty value/, argv.join(' '));
      }
    }
    for (const bad of ['null', '0', '[]', '{"a":1}', '[1]', '["", "x"]']) {
      const res = await attempt(['run', 'x', '--provider', 'mock', '--verify-argv', bad]);
      assert.equal(res.exit, 2, bad);
      assert.match(res.cap.stdoutText(), /--verify-argv must be/, bad);
    }

    // Single-dash and typographic-dash arguments are typos, not prompt text; `--` makes them literal.
    for (const stray of ['-api-key', '-y', '\u2014yes', '-apikey=sk-livesecret0123456789']) {
      const res = await attempt(['run', 'x', stray, 'v', '--provider', 'mock']);
      assert.equal(res.exit, 2, stray);
      assert.match(res.cap.stdoutText(), /unexpected argument/, stray);
      assert.doesNotMatch(res.cap.stdoutText(), /livesecret/, 'the value is never echoed');
    }
    assert.equal((await attempt(['chat', '-x'])).exit, 2);
    const literal = await attempt(['run', '--provider', 'mock', '--', '-fix', 'the', 'bug']);
    assert.equal(literal.exit, 0);

    const ok = await attempt(['run', 'x', '--provider', 'mock']);
    assert.equal(ok.exit, 0);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// Runs the CLI with --json and returns the exit code, captured output and the prompt text the session logged.
async function runWithPrompt(ws, argv, afterDoubleDash = []) {
  const cap = captureIo();
  const tail = afterDoubleDash.length ? ['--', ...afterDoubleDash] : [];
  const exit = await main([...argv, '--workspace', ws, '--session-dir', join(ws, 'sessions'), '--json', ...tail], cap.io);
  const header = cap.out.map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.type === 'session');
  const entries = header
    ? readFileSync(header.path, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    : [];
  const prompt = entries.find((e) => e.type === 'user/input')?.data?.text;
  const final = cap.out.map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.type === 'final');
  return { exit, cap, prompt, final };
}

test('cli: prompts that merely start with a dash are accepted; flag-shaped dashes and valueless repeatables are not', async () => {
  const ws = tempWs('jjh-dash-');
  try {
    for (const text of ['- list files', '-5 is negative', '-fix the bug', '\u2014 summarize this']) {
      const res = await runWithPrompt(ws, ['run', text, '--provider', 'mock']);
      assert.equal(res.exit, 0, text);
      assert.equal(res.prompt, text, 'the prompt reaches the session unchanged');
    }
    // After `--` everything is literal, including things that look like flags.
    const literal = await runWithPrompt(ws, ['run', '--provider', 'mock'], ['-fix', 'the', '--json']);
    assert.equal(literal.exit, 0);
    assert.equal(literal.prompt, '-fix the --json');

    for (const stray of ['-api-key', '-y', '\u2014yes', '--x', '-apikey=sk-livesecret0123456789']) {
      const res = await runWithPrompt(ws, ['run', 'x', stray, '--provider', 'mock']);
      assert.equal(res.exit, 2, stray);
    }

    // A bare repeatable option is stored as [true]; --grant was never read by the CLI and is now unknown.
    for (const flag of ['--pin', '--require-tool']) {
      const res = await runWithPrompt(ws, ['run', 'x', '--provider', 'mock', flag]);
      assert.equal(res.exit, 2, flag);
      assert.match(res.cap.stdoutText(), new RegExp(`${flag} requires a value`), flag);
    }
    const grant = await runWithPrompt(ws, ['run', 'x', '--provider', 'mock', '--grant', 'fs_write']);
    assert.equal(grant.exit, 2);
    assert.match(grant.cap.stdoutText(), /unknown option --grant/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('cli: a whitespace-only API key is rejected before any session or request', async () => {
  const ws = tempWs('jjh-blankkey-');
  const saved = { JJH_API_KEY: process.env.JJH_API_KEY, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
  delete process.env.JJH_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    for (const key of [' ', '\t ']) {
      const res = await runWithPrompt(ws, ['run', 'x', '--provider', 'openai', '--api-key', key, '--base-url', 'http://127.0.0.1:9']);
      assert.equal(res.exit, 2, JSON.stringify(key));
      assert.match(res.cap.stdoutText(), /requires an API key/);
    }
    assert.equal(existsSync(join(ws, 'sessions')), false);

    // chat takes the same guard, closes its readline and does not hang on EOF.
    const cap = captureIo();
    cap.io.stdin = scriptedStdin([]);
    assert.equal(await main(['chat', '--provider', 'openai', '--workspace', ws, '--session-dir', join(ws, 'sessions')], cap.io), 2);
    assert.match(cap.stderrText(), /requires an API key/);
    assert.equal(existsSync(join(ws, 'sessions')), false);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(ws, { recursive: true, force: true });
  }
});

test('cli: --verify-argv accepts a plain command and the camelCase alias; --help works on run and chat', async () => {
  const ws = tempWs('jjh-verifyargv-');
  try {
    for (const flag of ['--verify-argv', '--verifyArgv']) {
      const res = await runWithPrompt(ws, ['run', 'x', '--provider', 'mock', flag, 'node -v']);
      assert.equal(res.exit, 0, flag);
      assert.equal(res.final.verification.status, 'not_run', `${flag}: verification is configured, not silently dropped`);
    }
    const unset = await runWithPrompt(ws, ['run', 'x', '--provider', 'mock']);
    assert.equal(unset.final.verification, null);

    for (const argv of [['run', '--help'], ['chat', '--help'], ['--help']]) {
      const cap = captureIo();
      assert.equal(await main(argv, cap.io), 0, argv.join(' '));
      assert.match(cap.stdoutText(), /Usage:/);
    }
    const bogus = captureIo();
    assert.equal(await main(['run', '--help', '--bogus'], bogus.io), 2, 'unknown options still win over --help');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('cli: redactText scrubs known and pattern secrets, and still scrubs patterns when Config cannot load', () => {
  const known = redactText({ 'api-key': 'plainsecret-98765' }, 'upstream said plainsecret-98765 / Bearer abcdefgh12345678');
  assert.doesNotMatch(known, /plainsecret-98765|abcdefgh12345678/);

  const saved = process.env.JJH_RETENTION_POLICY;
  process.env.JJH_RETENTION_POLICY = '{not json';
  try {
    const fallback = redactText({}, 'Authorization: Bearer abcdefgh12345678 and sk-abcdefgh12345678');
    assert.doesNotMatch(fallback, /abcdefgh12345678/);
    assert.match(fallback, /REDACTED/);
    assert.equal(redactText({}, null), 'null', 'non-strings are stringified, not thrown on');
  } finally {
    if (saved === undefined) delete process.env.JJH_RETENTION_POLICY;
    else process.env.JJH_RETENTION_POLICY = saved;
  }
});

test('cli: error output is redacted before it reaches stderr or --json', async () => {
  const ws = tempWs('jjh-redact-');
  const secret = 'topsecretvalue-4821';
  // Hostile upstream: a 401 whose body echoes the credential it was sent.
  const server = createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end(`bad credential ${req.headers.authorization} / raw ${secret}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    for (const json of [false, true]) {
      const cap = captureIo();
      const exit = await main(['run', 'x', '--provider', 'openai', '--api-key', secret, '--base-url', baseUrl,
        '--max-attempts', '1', '--workspace', ws, '--session-dir', join(ws, 'sessions'), ...(json ? ['--json'] : [])], cap.io);
      assert.notEqual(exit, 0);
      const everything = cap.stderrText() + cap.stdoutText();
      assert.match(everything, /auth failed|401/, 'the upstream error still surfaces');
      assert.doesNotMatch(everything, new RegExp(secret), `json=${json}: key must not appear in CLI output`);
    }
    // The chat error handlers share the same redaction.
    const chat = captureIo();
    chat.io.stdin = scriptedStdin(['hello\n', '/exit\n']);
    await main(['chat', '--provider', 'openai', '--api-key', secret, '--base-url', baseUrl, '--max-attempts', '1',
      '--workspace', ws, '--session-dir', join(ws, 'sessions-chat')], chat.io);
    assert.doesNotMatch(chat.stderrText() + chat.stdoutText(), new RegExp(secret), 'chat output must not contain the key');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(ws, { recursive: true, force: true });
  }
});

test('cli: --help --all lists --jj-bin and verify failure exits non-zero', async () => {
  const capHelp = captureIo();
  assert.equal(await main(['--help', '--all'], capHelp.io), 0);
  assert.match(capHelp.stdoutText(), /--jj-bin <path>/);

  const ws = makeTempDir('jjh-verify-exit-');
  const session = join(ws, 'session.jsonl');
  const script = join(ws, 'script.json');
  writeFileSync(
    script,
    JSON.stringify([
      {
        kind: 'stream',
        toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'a.txt', content: 'bad\n' }) }],
      },
      { kind: 'stream', text: 'attempt 1' },
      { kind: 'stream', text: 'attempt 2' },
      { kind: 'stream', text: 'giving up' },
    ]),
  );
  const cap = captureIo();
  const exit = await main(
    [
      'run',
      'write a.txt',
      '--provider',
      'mock',
      '--script',
      script,
      '--workspace',
      ws,
      '--session',
      session,
      '--yes',
      '--verify-argv',
      JSON.stringify([process.execPath, '-e', 'process.exit(1)']),
      '--json',
    ],
    cap.io,
  );
  assert.equal(exit, 1);
  const final = JSON.parse(cap.stdoutText().trim().split('\n').at(-1));
  assert.equal(final.type, 'final');
  assert.equal(final.ok, false);
  assert.equal(final.exitCode, 1);
  assert.equal(final.stopReason, 'verify_failed_budget');
});

const failingWriter = (id) => ({
  kind: 'stream',
  toolCalls: [
    {
      id,
      name: 'process_exec',
      argsRaw: JSON.stringify({
        argv: ['node', '-e', "require('fs').writeFileSync('side.txt','x');process.exit(3)"],
      }),
    },
  ],
});

test('a failed command that changed files still triggers verification', async () => {
  const ws = tempWs('jjh-failed-cmd-verify-');
  try {
    const rt = createRuntime({
      workspaceRoot: ws,
      provider: 'mock',
      execAllowlist: ['node'],
      script: [failingWriter('p1'), { kind: 'stream', text: 'done' }, { kind: 'stream', text: 'done' }, { kind: 'stream', text: 'done' }],
      sessionPath: join(ws, 'session.jsonl'),
      verifyArgv: [process.execPath, '-e', 'process.exit(1)'],
      approvalPrompt: async () => 'allow_once',
    });
    const res = await rt.run({ text: 'run the build' });
    assert.equal(existsSync(join(ws, 'side.txt')), true, 'the failed command did change the worktree');
    assert.equal(res.stopReason, 'verify_failed_budget');
    assert.equal(rt.session.find('verify/result').length, 2);
    const mutation = rt.session.find('worktree/mutation');
    assert.equal(mutation.length, 1);
    assert.equal(mutation[0].data.commandFailed, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('a denied command does not count as a mutation, so verification stays idle', async () => {
  const ws = tempWs('jjh-denied-cmd-verify-');
  try {
    const rt = createRuntime({
      workspaceRoot: ws,
      provider: 'mock',
      execAllowlist: ['node'],
      script: [failingWriter('p1'), { kind: 'stream', text: 'done' }],
      sessionPath: join(ws, 'session.jsonl'),
      verifyArgv: [process.execPath, '-e', 'process.exit(1)'],
      approvalPrompt: async () => 'deny',
    });
    const res = await rt.run({ text: 'run the build' });
    assert.equal(existsSync(join(ws, 'side.txt')), false);
    assert.equal(res.stopReason, 'completed');
    assert.equal(rt.session.find('verify/result').length, 0);
    assert.equal(rt.session.find('worktree/mutation').length, 0);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('a failed command that changed files is rolled back when verification fails', { skip: !HAS_JJ }, async () => {
  const repo = tempWs('jjh-failed-cmd-rollback-');
  const sessionDir = tempWs('jjh-failed-cmd-rollback-sess-');
  try {
    const jj = (args) => spawnSync(JJ_BIN, ['--no-pager', '--color=never', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(jj(['git', 'init']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
    writeFileSync(join(repo, 'app.txt'), 'good\n');
    assert.equal(jj(['commit', '-m', 'seed']).status, 0);

    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj', 'node'],
      provider: 'mock',
      script: [failingWriter('p1'), { kind: 'stream', text: 'done' }, { kind: 'stream', text: 'done' }],
      sessionPath: join(sessionDir, 'session.jsonl'),
      verifyArgv: [process.execPath, '-e', 'process.exit(1)'],
      maxContinuations: 1,
      rollbackOnVerifyFail: true,
      approvalPrompt: async () => 'allow_once',
    });
    const res = await rt.run({ text: 'run the build' });
    assert.equal(res.stopReason, 'verify_failed_rolled_back');
    assert.equal(existsSync(join(repo, 'side.txt')), false);
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('cli: plain max_steps exits non-zero; finishReason length is not completed', async () => {
  const ws = tempWs('jjh-max-steps-');
  const lengthWs = tempWs('jjh-length-');
  try {
    const script = join(ws, 'script.json');
    writeFileSync(
      script,
      JSON.stringify([
        { kind: 'stream', toolCalls: [{ id: 'g1', name: 'fs_glob', argsRaw: '{"pattern":"*"}' }] },
        { kind: 'stream', text: 'hit cap' },
      ]),
    );
    const cap = captureIo();
    const exit = await main(
      [
        'run',
        'hit step cap',
        '--provider',
        'mock',
        '--script',
        script,
        '--workspace',
        ws,
        '--session',
        join(ws, 's.jsonl'),
        '--max-steps',
        '1',
        '--json',
      ],
      cap.io,
    );
    assert.equal(exit, 1);
    const final = JSON.parse(cap.stdoutText().trim().split('\n').at(-1));
    assert.equal(final.stopReason, 'max_steps');
    assert.equal(final.ok, false);

    const lengthScript = join(lengthWs, 'script.json');
    writeFileSync(lengthScript, JSON.stringify([{ kind: 'stream', text: 'truncated…', finishReason: 'length' }]));
    const capLen = captureIo();
    const exitLen = await main(
      [
        'run',
        'truncated reply',
        '--provider',
        'mock',
        '--script',
        lengthScript,
        '--workspace',
        lengthWs,
        '--session',
        join(lengthWs, 's.jsonl'),
        '--json',
      ],
      capLen.io,
    );
    assert.equal(exitLen, 1);
    const finalLen = JSON.parse(capLen.stdoutText().trim().split('\n').at(-1));
    assert.equal(finalLen.stopReason, 'length');
    assert.equal(finalLen.ok, false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(lengthWs, { recursive: true, force: true });
  }
});

const globCall = (id) => ({
  kind: 'stream',
  toolCalls: [{ id, name: 'fs_glob', argsRaw: '{"pattern":"*"}' }],
});

test('max-steps bounds a model that keeps calling tools, and a final answer on the cap step completes', async () => {
  const ws = tempWs('jjh-max-steps-bound-');
  try {
    const runWith = (script, maxSteps, name) => {
      const rt = createRuntime({
        workspaceRoot: ws,
        provider: 'mock',
        script,
        maxSteps,
        sessionPath: join(ws, `${name}.jsonl`),
      });
      return { rt, run: () => rt.run({ text: 'go' }) };
    };

    const runaway = runWith([globCall('a1'), globCall('a2'), globCall('a3'), globCall('a4'), { kind: 'stream', text: 'late' }], 2, 'runaway');
    const capped = await runaway.run();
    assert.equal(capped.stopReason, 'max_steps');
    assert.equal(capped.ok, false);
    assert.equal(capped.steps, 2);
    assert.equal(runaway.rt.inner.script.length, 3, 'no LLM request is made after the cap');
    assert.equal(validateReplay(runaway.rt.session.entries()).ok, true);

    const exact = runWith([globCall('b1'), { kind: 'stream', text: 'answer on the cap step' }], 2, 'exact');
    const done = await exact.run();
    assert.equal(done.stopReason, 'completed');
    assert.equal(done.ok, true);
    assert.equal(done.steps, 2);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('max-steps with rollbackOnVerifyFail restores the turn baseline', { skip: !HAS_JJ }, async () => {
  const repo = tempWs('jjh-max-steps-rollback-');
  const sessionDir = tempWs('jjh-max-steps-rollback-sess-');
  try {
    const jj = (args) => spawnSync(JJ_BIN, ['--no-pager', '--color=never', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(jj(['git', 'init']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
    writeFileSync(join(repo, 'app.txt'), 'good\n');
    assert.equal(jj(['commit', '-m', 'seed']).status, 0);

    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj'],
      provider: 'mock',
      maxSteps: 2,
      script: [
        {
          kind: 'stream',
          toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'app.txt', content: 'broken\n' }) }],
        },
        globCall('g1'),
        globCall('g2'),
        { kind: 'stream', text: 'never' },
      ],
      sessionPath: join(sessionDir, 'session.jsonl'),
      rollbackOnVerifyFail: true,
      approvalPrompt: async () => 'allow_once',
    });
    const res = await rt.run({ text: 'edit then loop' });
    assert.equal(res.stopReason, 'max_steps_rolled_back');
    assert.equal(res.ok, false);
    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'good\n');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('jj snapshot: retried after failure and re-scoped on each chat turn', { skip: !HAS_JJ }, async () => {
  const repo = tempWs('jjh-jj-snap-scope-');
  const sessionDir = tempWs('jjh-jj-snap-scope-sess-');
  try {
    const jj = (args) => spawnSync(JJ_BIN, ['--no-pager', '--color=never', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(jj(['git', 'init']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
    writeFileSync(join(repo, 'app.txt'), 't1\n');
    assert.equal(jj(['commit', '-m', 'seed']).status, 0);

    let snapCalls = 0;
    const spawnFn = (cmd, args, opts) => {
      if (cmd === JJ_BIN && args.includes('op') && args.includes('log')) {
        snapCalls++;
        if (snapCalls === 1) {
          // First snapshot attempt fails; next mutating tool should retry.
          return spawn(process.execPath, ['-e', 'process.exit(1)'], opts);
        }
      }
      return spawn(cmd, args, opts);
    };

    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj', 'node', process.execPath],
      provider: 'mock',
      configPath: 'none',
      script: [
        {
          kind: 'stream',
          toolCalls: [
            { id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'app.txt', content: 'retry-1\n' }) },
            { id: 'w2', name: 'fs_write', argsRaw: JSON.stringify({ path: 'extra.txt', content: 'x\n' }) },
          ],
        },
        { kind: 'stream', text: 'turn1 done' },
        {
          kind: 'stream',
          toolCalls: [{ id: 'w3', name: 'fs_write', argsRaw: JSON.stringify({ path: 'app.txt', content: 'turn2\n' }) }],
        },
        { kind: 'stream', text: 'turn2 done' },
      ],
      sessionPath: join(sessionDir, 'session.jsonl'),
      jjSnapshot: true,
      seal: false,
      approvalPrompt: async () => 'allow_tool',
      spawnFn,
    });

    const turn1 = await rt.run({ text: 'turn one', seal: false });
    assert.equal(turn1.ok, true);
    assert.equal(rt.session.find('jj/snapshot_skipped').length, 1);
    assert.equal(rt.session.find('jj/snapshot').length, 1, 'second mutating tool retries snapshot');
    const snapAfterTurn1 = rt.session.find('jj/snapshot')[0].data.opId;

    const turn2 = await rt.run({ text: 'turn two', seal: false });
    assert.equal(turn2.ok, true);
    const snaps = rt.session.find('jj/snapshot');
    assert.equal(snaps.length, 2, 'each turn captures its own baseline');
    assert.notEqual(snaps[1].data.opId, snapAfterTurn1);
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('abort path runs beforeStop rollback when rollbackOnVerifyFail is set', { skip: !HAS_JJ }, async () => {
  const repo = tempWs('jjh-jj-abort-rb-');
  const sessionDir = tempWs('jjh-jj-abort-rb-sess-');
  try {
    const jj = (args) => spawnSync(JJ_BIN, ['--no-pager', '--color=never', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(jj(['git', 'init']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
    writeFileSync(join(repo, 'app.txt'), 'good\n');
    assert.equal(jj(['commit', '-m', 'seed']).status, 0);

    const controller = new AbortController();
    let abortedDuringExec = false;
    const spawnFn = (cmd, args, opts) => {
      const child = spawn(cmd, args, opts);
      // Abort once the long process_exec actually starts (after p1's jj snapshot completes).
      if (cmd === 'node' && !abortedDuringExec) {
        abortedDuringExec = true;
        setImmediate(() => controller.abort());
      }
      return child;
    };

    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj', 'node'],
      provider: 'mock',
      configPath: 'none',
      script: [
        {
          kind: 'stream',
          toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'app.txt', content: 'broken\n' }) }],
        },
        {
          kind: 'stream',
          toolCalls: [
            {
              id: 'p1',
              name: 'process_exec',
              argsRaw: JSON.stringify({ argv: ['node', '-e', 'setTimeout(()=>{}, 5000)'], timeoutMs: 10000 }),
            },
          ],
        },
        { kind: 'stream', text: 'never' },
      ],
      sessionPath: join(sessionDir, 'session.jsonl'),
      rollbackOnVerifyFail: true,
      approvalPrompt: async () => 'allow_once',
      spawnFn,
    });

    const res = await rt.run({ text: 'mutate then abort', signal: controller.signal });
    assert.equal(abortedDuringExec, true);
    assert.equal(res.stopReason, 'aborted_rolled_back');
    const rollbacks = rt.session.find('jj/rollback');
    assert.equal(rollbacks.length, 1);
    assert.equal(rollbacks[0].data.ok, true);
    assert.equal(rollbacks[0].data.reason, 'aborted');
    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'good\n');
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('abort during jj snapshot capture finishes snapshot cleanly and rolls back without stale locks', { skip: !HAS_JJ }, async () => {
  const repo = tempWs('jjh-jj-abort-snap-');
  const sessionDir = tempWs('jjh-jj-abort-snap-sess-');
  try {
    const jj = (args) => spawnSync(JJ_BIN, ['--no-pager', '--color=never', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(jj(['git', 'init']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
    assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
    writeFileSync(join(repo, 'app.txt'), 'good\n');
    assert.equal(jj(['commit', '-m', 'seed']).status, 0);

    const controller = new AbortController();
    let opLogCalls = 0;
    let nodeSpawned = false;
    const spawnFn = (cmd, args, opts) => {
      if (cmd === 'node') nodeSpawned = true;
      const child = spawn(cmd, args, opts);
      // Fire abort mid-flight during the 2nd jj op log (per-mutation snapshot before p1).
      // jj must not be SIGTERM'd while holding colocated .git/*.lock files, and p1 must not run.
      if (cmd === JJ_BIN && args.includes('op') && args.includes('log')) {
        opLogCalls++;
        if (opLogCalls === 2) {
          setImmediate(() => controller.abort());
        }
      }
      return child;
    };

    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj', 'node'],
      provider: 'mock',
      configPath: 'none',
      script: [
        {
          kind: 'stream',
          toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'app.txt', content: 'broken\n' }) }],
        },
        {
          kind: 'stream',
          toolCalls: [
            {
              id: 'p1',
              name: 'process_exec',
              argsRaw: JSON.stringify({ argv: ['node', '-e', 'process.exit(0)'], timeoutMs: 10000 }),
            },
          ],
        },
        { kind: 'stream', text: 'never' },
      ],
      sessionPath: join(sessionDir, 'session.jsonl'),
      rollbackOnVerifyFail: true,
      approvalPrompt: async () => 'allow_once',
      spawnFn,
    });

    const res = await rt.run({ text: 'abort during snapshot', signal: controller.signal });
    assert.equal(opLogCalls, 2);
    assert.equal(rt.session.find('jj/snapshot_skipped').length, 0, 'in-flight jj snapshot must finish instead of being killed');
    assert.equal(rt.session.find('jj/checkpoint').length, 2);
    assert.equal(nodeSpawned, false, 'mutating tool must not execute after abort during its snapshot');
    assert.equal(res.stopReason, 'aborted_rolled_back');
    const rollbacks = rt.session.find('jj/rollback');
    assert.equal(rollbacks.length, 1);
    assert.equal(rollbacks[0].data.ok, true);
    assert.equal(rollbacks[0].data.reason, 'aborted');
    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'good\n');
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('required checks report the latest result and preserve optional tool behavior', async () => {
  const ws = tempWs();
  try {
    const script = join(ws, 'script.json');
    const command = (id, status) => ({
      kind: 'stream',
      toolCalls: [{
        id, name: 'process_exec',
        argsRaw: JSON.stringify({ argv: [process.execPath, '-e', `process.exit(${status})`] }),
      }],
    });
    let i = 0;
    async function run(scripted, extra) {
      writeFileSync(script, JSON.stringify([...scripted, { kind: 'stream', text: 'done' }]));
      const cap = captureIo();
      const exit = await main(['run', 'check a process', '--provider', 'mock', '--script', script, '--json', '--workspace', ws,
        '--session', join(ws, `run-${i++}.jsonl`), '--yes', '--exec-allowlist', 'node', ...extra], cap.io);
      return { exit, final: JSON.parse(cap.out.at(-1)) };
    }
    const required = ['--require-tool', 'process_exec'];
    const failed = await run([command('p1', 7)], required);
    assert.equal(failed.exit, 1);
    assert.deepEqual(failed.final.requiredChecks, [{ name: 'process_exec', status: 'failed', exitCode: 7 }]);
    const recovered = await run([command('p1', 7), command('p2', 0)], required);
    assert.equal(recovered.exit, 0);
    assert.deepEqual(recovered.final.requiredChecks, [{ name: 'process_exec', status: 'passed', exitCode: 0 }]);
    const regression = await run([command('p1', 0), command('p2', 7)], required);
    assert.equal(regression.exit, 1);
    const optional = await run([command('p1', 7)], []);
    assert.equal(optional.exit, 0);
    const unknown = await run([], ['--require-tool', 'not_a_tool']);
    assert.equal(unknown.exit, 2);
    assert.equal(unknown.final.type, 'error');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('run validates its own session: final.validationOk is true for non-replay providers', async () => {
  const ws = tempWs();
  try {
    const cap = captureIo();
    const exit = await main(
      ['run', 'say hi', '--provider', 'mock', '--workspace', ws, '--session', join(ws, 's.jsonl'), '--json'],
      cap.io,
    );
    assert.equal(exit, 0, cap.stderrText());
    const final = JSON.parse(cap.out.join('').trim().split('\n').at(-1));
    assert.equal(final.type, 'final');
    assert.equal(final.validationOk, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
