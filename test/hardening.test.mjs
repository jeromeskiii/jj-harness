// Gap-closing tests: path-grant traversal, approval replay across --resume,
// compaction x tool-pairing, and session validator ordering. Deterministic; no jj/network needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeTempDir } from './tmp-helper.mjs';
import { SessionLog } from '../src/session/log.mjs';
import { deriveMessages, validateReplay } from '../src/session/derive.mjs';
import { findDanglingToolCalls, repairToolPairing } from '../src/session/repair.mjs';
import { PermissionPolicy } from '../src/runtime/permissions.mjs';
import { CLEARED_TOOL_RESULT, CompactionSubsystem } from '../src/runtime/compaction.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';

const FIXED_NOW = () => new Date('2026-12-01T00:00:00.000Z');

function newLog(dir = makeTempDir('jjh-hardening-')) {
  return SessionLog.create({
    path: join(dir, 's.jsonl'),
    workspaceRoot: dir,
    redact: (v) => v,
    now: FIXED_NOW,
  });
}

function policyOn(session, { prompt, allowlist = ['node'] } = {}) {
  return new PermissionPolicy({ session, config: { allowlist, sandbox: 'local' }, prompt });
}

// --- Path-grant traversal ------------------------------------------------------------------

const WRITE_DEF = { name: 'fs_write', tier: 'write' };

test('P1 path grant: ".." segments cannot escape or sidestep a granted prefix', async () => {
  const grantee = policyOn(newLog(), { prompt: async () => 'allow_path' });
  await grantee.evaluate({ toolDef: WRITE_DEF, args: { path: 'src' }, toolCallId: 'g1' });

  const prompts = [];
  const session = grantee.session;
  const policy = policyOn(session, {
    prompt: async (req) => {
      prompts.push(req.path);
      return 'deny';
    },
  });

  const escapes = [
    'src/../.jj/config.toml',
    'src/../../outside.txt',
    'src/a/../../secret.txt',
    './src/../.git/config',
    'src\\..\\.jj\\config.toml',
    '../src/a.js',
    '/etc/passwd',
  ];
  for (const [i, path] of escapes.entries()) {
    const res = await policy.evaluate({ toolDef: WRITE_DEF, args: { path }, toolCallId: `t${i}` });
    assert.equal(res.allowed, false, `grant on "src" must not allow ${JSON.stringify(path)}`);
    assert.notEqual(res.reason, 'session_path_grant', path);
  }
});

test('P1 path grant: equivalent spellings inside the granted prefix still match', async () => {
  const session = newLog();
  await policyOn(session, { prompt: async () => 'allow_path' }).evaluate({
    toolDef: WRITE_DEF,
    args: { path: 'src' },
    toolCallId: 'g1',
  });
  const policy = policyOn(session, { prompt: async () => 'deny' });
  for (const [i, path] of ['src/a.js', './src/a.js', 'src//a.js', 'src/./a.js', 'src/x/../a.js'].entries()) {
    const res = await policy.evaluate({ toolDef: WRITE_DEF, args: { path }, toolCallId: `ok${i}` });
    assert.equal(res.allowed, true, path);
    assert.equal(res.reason, 'session_path_grant', path);
  }
  // sibling with a shared prefix is not inside the grant
  const sibling = await policy.evaluate({ toolDef: WRITE_DEF, args: { path: 'src-evil/a.js' }, toolCallId: 's1' });
  assert.equal(sibling.allowed, false);
});

test('P1 path grant: a grant is scoped to its tool', async () => {
  const session = newLog();
  await policyOn(session, { prompt: async () => 'allow_path' }).evaluate({
    toolDef: WRITE_DEF,
    args: { path: 'src' },
    toolCallId: 'g1',
  });
  const policy = policyOn(session, { prompt: async () => 'deny' });
  const res = await policy.evaluate({
    toolDef: { name: 'fs_edit', tier: 'write' },
    args: { path: 'src/a.js' },
    toolCallId: 'e1',
  });
  assert.equal(res.allowed, false);
});

// --- Approval replay across --resume -------------------------------------------------------

const EXEC_DEF = { name: 'process_exec', tier: 'process', command: (args) => args.argv };
const argv = (...rest) => ({ argv: ['node', ...rest] });

async function approveOnce(session, toolCallId, args, toolDef = EXEC_DEF) {
  const policy = policyOn(session, { prompt: async () => 'allow_once' });
  const res = await policy.evaluate({ toolDef, args, toolCallId });
  assert.equal(res.allowed, true);
}

function resumed(session) {
  return SessionLog.open({ path: session.path, redact: (v) => v, now: FIXED_NOW });
}

test('P1 resume: a recorded approval replays only for the identical (toolCallId, args)', async () => {
  const session = newLog();
  await approveOnce(session, 'p1', argv('-e', '1'));

  const prompts = [];
  const policy = policyOn(resumed(session), {
    prompt: async (req) => {
      prompts.push(req.toolCallId);
      return 'deny';
    },
  });

  const same = await policy.evaluate({ toolDef: EXEC_DEF, args: argv('-e', '1'), toolCallId: 'p1' });
  assert.equal(same.allowed, true);
  assert.equal(same.reason, 'recorded_approval');
  assert.deepEqual(prompts, []);
});

test('P1 resume: an old approval is not reusable for a new call (new id, same args)', async () => {
  const session = newLog();
  await approveOnce(session, 'p1', argv('-e', '1'));

  const prompts = [];
  const policy = policyOn(resumed(session), {
    prompt: async (req) => {
      prompts.push(req.toolCallId);
      return 'deny';
    },
  });
  const res = await policy.evaluate({ toolDef: EXEC_DEF, args: argv('-e', '1'), toolCallId: 'p2' });
  assert.equal(res.allowed, false);
  assert.equal(res.reason, 'prompt_denied');
  assert.deepEqual(prompts, ['p2']);
});

test('P1 resume: reusing a toolCallId with new args is denied, not replayed', async () => {
  const session = newLog();
  await approveOnce(session, 'p1', argv('-e', '1'));

  const prompts = [];
  const policy = policyOn(resumed(session), {
    prompt: async (req) => {
      prompts.push(req.argsHash);
      return 'deny';
    },
  });
  const res = await policy.evaluate({ toolDef: EXEC_DEF, args: argv('-e', 'process.exit(1)'), toolCallId: 'p1' });
  assert.equal(res.allowed, false);
  assert.equal(res.reason, 'prompt_denied');
  assert.equal(res.replay, undefined);
  assert.equal(prompts.length, 1);
  assert.equal(
    session.events.filter((e) => e.type === 'permission/approval' && e.data.decision === 'allow').length,
    1,
    'no new allow approval is recorded for the denied call',
  );
});

test('P1 resume: a recorded approval does not carry over to a different tool with the same id and args', async () => {
  const session = newLog();
  await approveOnce(session, 'p1', argv('-e', '1'));

  const otherTool = { name: 'other_exec', tier: 'process', command: (args) => args.argv };
  const policy = policyOn(resumed(session), { prompt: async () => 'deny' });
  const res = await policy.evaluate({ toolDef: otherTool, args: argv('-e', '1'), toolCallId: 'p1' });
  assert.equal(res.allowed, false);
  assert.notEqual(res.reason, 'recorded_approval');
});

test('P1 resume: a recorded deny is never replayed as allow', async () => {
  const session = newLog();
  const denier = policyOn(session, { prompt: async () => 'deny' });
  assert.equal((await denier.evaluate({ toolDef: EXEC_DEF, args: argv('-e', '1'), toolCallId: 'p1' })).allowed, false);

  let prompts = 0;
  const policy = policyOn(resumed(session), {
    prompt: async () => {
      prompts++;
      return 'deny';
    },
  });
  const res = await policy.evaluate({ toolDef: EXEC_DEF, args: argv('-e', '1'), toolCallId: 'p1' });
  assert.equal(res.allowed, false);
  assert.equal(prompts, 1, 'still prompts after resume');
});

test('P1 resume: a narrowed allowlist beats a recorded approval', async () => {
  const session = newLog();
  await approveOnce(session, 'p1', argv('-e', '1'));
  const policy = policyOn(resumed(session), { allowlist: [], prompt: async () => 'allow_once' });
  const res = await policy.evaluate({ toolDef: EXEC_DEF, args: argv('-e', '1'), toolCallId: 'p1' });
  assert.equal(res.allowed, false);
  assert.equal(res.reason, 'not_in_allowlist');
});

test('P1 resume e2e: resumed runtime re-prompts when the model reuses a call id with different args', async () => {
  const ws = makeTempDir('jjh-resume-');
  const sessionPath = join(ws, 's.jsonl');
  const call = (id, ...rest) => ({
    kind: 'stream',
    toolCalls: [{ id, name: 'process_exec', argsRaw: JSON.stringify(argv(...rest)) }],
  });

  const first = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [call('x1', '-e', '1'), { kind: 'stream', text: 'first done' }],
    sessionPath,
    approvalPrompt: async () => 'allow_once',
  });
  assert.equal((await first.run({ text: 'run', seal: false })).ok, true);

  const prompts = [];
  const second = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [
      call('x1', '-e', 'process.exit(3)'), // same id, new args
      call('x2', '-e', '1'), // new id, args identical to the approved call
      { kind: 'stream', text: 'second done' },
    ],
    resumePath: sessionPath,
    approvalPrompt: async (req) => {
      prompts.push(req.toolCallId);
      return 'deny';
    },
  });
  assert.equal((await second.run({ text: 'run again', seal: false })).ok, true);
  assert.deepEqual(prompts, ['x1', 'x2'], 'neither call may ride on the old approval');
  const results = second.session.find('tool/result').slice(-2);
  assert.ok(results.every((r) => r.data.denied === true));
  assert.equal(validateReplay(second.session.entries()).ok, true);
});

// --- Compaction x tool pairing -------------------------------------------------------------

// Invariants a provider enforces: no orphan results; results directly follow their assistant call.
function pairingViolations(messages) {
  const problems = [];
  const seen = new Set();
  messages.forEach((m, i) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      for (const t of m.toolCalls) seen.add(t.id);
      const ids = new Set(m.toolCalls.map((t) => t.id));
      let j = i + 1;
      while (messages[j]?.role === 'tool') {
        ids.delete(messages[j].toolCallId);
        j++;
      }
      // anything still in `ids` must be genuinely unanswered, not answered later (non-adjacent)
      for (const id of ids) {
        if (messages.slice(j).some((x) => x.role === 'tool' && x.toolCallId === id)) {
          problems.push(`result for ${id} is not adjacent to its call`);
        }
      }
    }
    if (m.role === 'tool' && !seen.has(m.toolCallId)) problems.push(`orphan tool result ${m.toolCallId}`);
  });
  return problems;
}

function compactor(session, config = { contextWindow: 1, compactionMargin: 0, recentTurns: 1 }) {
  return new CompactionSubsystem({ config, session, llm: { summarize: async () => 'SUMMARY' } });
}

const assistantCalling = (...ids) => ({
  role: 'assistant',
  content: '',
  toolCalls: ids.map((id) => ({ id, name: 'fs_read', argsRaw: '{}' })),
});
const toolResult = (id) => ({ role: 'tool', toolCallId: id, name: 'fs_read', content: '{}', isError: false });

function fakeSession() {
  let seq = 0;
  return { lastOfType: () => null, append: (type, data) => ({ seq: ++seq, type, data }) };
}

test('P2 x K2: a closed pair in dropped history leaves no orphan result behind', async () => {
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old turn' },
    assistantCalling('done-1'),
    toolResult('done-1'),
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'recent turn' },
    { role: 'assistant', content: 'recent answer' },
  ];
  const res = await compactor(fakeSession()).compact({ messages, turn: 2, step: 1, atTurnBoundary: true });
  assert.equal(res.compacted, true);
  assert.deepEqual(pairingViolations(res.postMessages), []);
  assert.ok(!res.postMessages.some((m) => m.role === 'tool'));
});

test('P2 x K2: a partially answered multi-call message keeps the call and its answered result together', async () => {
  const open = assistantCalling('a', 'b');
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old turn' },
    open,
    toolResult('a'), // 'b' still pending
    { role: 'user', content: 'recent turn' },
  ];
  const res = await compactor(fakeSession()).compact({ messages, turn: 2, step: 1, atTurnBoundary: true });
  assert.equal(res.compacted, true);
  assert.ok(res.postMessages.includes(open), 'assistant with a pending call survives');
  assert.ok(res.postMessages.some((m) => m.role === 'tool' && m.toolCallId === 'a'), 'answered sibling kept');
  assert.deepEqual(pairingViolations(res.postMessages), []);
});

test('P2 x K2: open pair in an old turn stays before the recent turn it was retained with', async () => {
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old turn' },
    assistantCalling('open-1'),
    { role: 'user', content: 'recent turn' },
    { role: 'assistant', content: 'recent answer' },
  ];
  const res = await compactor(fakeSession()).compact({ messages, turn: 2, step: 1, atTurnBoundary: true });
  const roles = res.postMessages.map((m) => m.role);
  assert.equal(roles.indexOf('assistant'), 2, 'retained open call keeps its original relative order');
  assert.ok(res.postMessages.findIndex((m) => m.toolCalls) < res.postMessages.findIndex((m) => m.content === 'recent turn'));
});

test('P2 x K2: crash-repaired dangling call is compacted as a closed pair, log still validates', async () => {
  const log = newLog();
  log.append('system', { text: 'sys', templateVersion: log.header.promptTemplateVersion });
  log.append('user/input', { text: 'turn one' });
  log.append('llm/stream', { assistant: { text: '', toolCalls: [{ id: 'c1', name: 'fs_read', argsRaw: '{}' }] } });
  log.append('tool/call', { toolCallId: 'c1', name: 'fs_read', argsRaw: '{}' });

  const reopened = resumed(log);
  assert.equal(findDanglingToolCalls(reopened.entries()).length, 1);
  repairToolPairing(reopened);
  reopened.append('user/input', { text: 'turn two' });
  reopened.append('llm/stream', { assistant: { text: 'answer two' } });

  const messages = deriveMessages(reopened.entries());
  assert.deepEqual(pairingViolations(messages), []);
  const res = await compactor(reopened).compact({ messages, turn: 2, step: 1, atTurnBoundary: true });
  assert.equal(res.compacted, true);
  assert.deepEqual(pairingViolations(res.postMessages), []);
  assert.deepEqual(deriveMessages(reopened.entries()), res.postMessages);
  assert.equal(findDanglingToolCalls(reopened.entries()).length, 0);
  const report = validateReplay(reopened.entries());
  assert.equal(report.ok, true, JSON.stringify(report.errors));
});

// Compaction keeps an open call in place; deriveMessages places a result synthesized afterwards
// directly after that call. Only reachable via createRuntime when skipRepair is set.
test('P2 x K2: compaction retaining an open pair, then crash repair, keeps the result adjacent to its call', async () => {
  const log = newLog();
  log.append('system', { text: 'sys', templateVersion: log.header.promptTemplateVersion });
  log.append('user/input', { text: 'turn one' });
  log.append('llm/stream', { assistant: { text: '', toolCalls: [{ id: 'c1', name: 'fs_read', argsRaw: '{}' }] } });
  log.append('tool/call', { toolCallId: 'c1', name: 'fs_read', argsRaw: '{}' });
  log.append('user/input', { text: 'turn two' });
  log.append('llm/stream', { assistant: { text: 'answer two' } });

  const messages = deriveMessages(log.entries());
  const res = await compactor(log).compact({ messages, turn: 2, step: 1, atTurnBoundary: true });
  assert.equal(res.compacted, true);
  assert.ok(res.postMessages.some((m) => m.toolCalls), 'open call retained');

  repairToolPairing(log);
  const derived = deriveMessages(log.entries());
  assert.deepEqual(pairingViolations(derived), []);
  const callAt = derived.findIndex((m) => m.toolCalls);
  assert.equal(derived[callAt + 1].role, 'tool', 'result directly follows c1');
  assert.equal(derived[callAt + 1].toolCallId, 'c1');
  assert.equal(derived[callAt + 2].content, 'turn two', 'retained recent turn follows the result');
  assert.equal(validateReplay(log.entries()).ok, true);
});

test('P2: single-prompt agentic run compacts at API-round boundaries, not one giant turn', async () => {
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'do the whole task' },
    assistantCalling('r1'),
    toolResult('r1'),
    assistantCalling('r2'),
    toolResult('r2'),
    { role: 'assistant', content: 'final answer' },
  ];
  const res = await compactor(fakeSession()).compact({ messages, turn: 1, step: 1, atTurnBoundary: true });
  assert.equal(res.compacted, true, 'old agentic rounds are droppable without a new user turn');
  assert.ok(!res.postMessages.some((m) => m.role === 'tool'));
  assert.ok(res.postMessages.some((m) => m.content === 'final answer'));
  assert.deepEqual(pairingViolations(res.postMessages), []);
});

test('P2 microcompact: old tool results are cleared to a placeholder, recent content and replay stay valid', () => {
  const log = newLog();
  log.append('system', { text: 'sys', templateVersion: log.header.promptTemplateVersion });
  log.append('user/input', { text: 'turn one' });
  log.append('llm/stream', { assistant: { text: '', toolCalls: [{ id: 'c1', name: 'fs_read', argsRaw: '{}' }] } });
  log.append('tool/result', { toolCallId: 'c1', name: 'fs_read', content: 'OLD BIG OUTPUT '.repeat(40), isError: false });
  log.append('llm/stream', { assistant: { text: 'answer one' } });
  log.append('user/input', { text: 'turn two' });
  log.append('llm/stream', { assistant: { text: '', toolCalls: [{ id: 'c2', name: 'fs_read', argsRaw: '{}' }] } });
  log.append('tool/result', { toolCallId: 'c2', name: 'fs_read', content: 'RECENT BIG OUTPUT', isError: false });
  log.append('llm/stream', { assistant: { text: 'answer two' } });

  const messages = deriveMessages(log.entries());
  const sub = compactor(log, { contextWindow: 1, compactionMargin: 0, recentTurns: 2 });
  const res = sub.microcompact({ messages, trigger: 'threshold', turn: 2, step: 1, atTurnBoundary: true });
  assert.equal(res.compacted, true);
  assert.equal(res.mode, 'elide');
  assert.equal(res.elided, 1);
  assert.deepEqual(res.elidedCallIds, ['c1']);
  const byCall = new Map(res.postMessages.filter((m) => m.role === 'tool').map((m) => [m.toolCallId, m]));
  assert.equal(byCall.get('c1').content, CLEARED_TOOL_RESULT);
  assert.equal(byCall.get('c2').content, 'RECENT BIG OUTPUT');
  assert.deepEqual(pairingViolations(res.postMessages), []);
  assert.equal(res.postMessages.length, messages.length, 'structure preserved, only payloads cleared');
  const events = log.entries().filter((e) => e.type === 'compaction');
  assert.equal(events.length, 1);
  assert.equal(events[0].data.mode, 'elide');
  assert.equal(events[0].data.tokensAfter < events[0].data.tokensBefore, true);
  assert.equal(validateReplay(log.entries()).ok, true);
  assert.equal(deriveMessages(log.entries()).find((m) => m.toolCallId === 'c1').content, CLEARED_TOOL_RESULT);
  // A second elision finds nothing left to clear.
  const again = sub.microcompact({
    messages: deriveMessages(log.entries()),
    trigger: 'threshold',
    turn: 2,
    step: 1,
    atTurnBoundary: true,
  });
  assert.equal(again.compacted, false);
});

test('P2 microcompact: pinned files and recent tool results survive; an open call is untouched', () => {
  const pending = assistantCalling('open-2');
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '<pinned_file path="p.md">\nPIN\n</pinned_file>' },
    { role: 'user', content: 'old turn' },
    assistantCalling('c1'),
    toolResult('c1'),
    pending,
    { role: 'user', content: 'recent turn' },
    assistantCalling('c3'),
    { role: 'tool', toolCallId: 'c3', name: 'fs_read', content: 'RECENT OUTPUT', isError: false },
    { role: 'assistant', content: 'recent answer' },
  ];
  const res = compactor(fakeSession(), { contextWindow: 1, compactionMargin: 0, recentTurns: 2 }).microcompact({
    messages,
    turn: 2,
    step: 1,
    atTurnBoundary: true,
  });
  assert.equal(res.compacted, true);
  assert.deepEqual(res.elidedCallIds, ['c1']);
  const byCall = new Map(res.postMessages.filter((m) => m.role === 'tool').map((m) => [m.toolCallId, m]));
  assert.equal(byCall.get('c1').content, CLEARED_TOOL_RESULT);
  assert.equal(byCall.get('c3').content, 'RECENT OUTPUT');
  assert.ok(res.postMessages.includes(pending), 'open tool call kept verbatim');
  assert.ok(res.postMessages.some((m) => String(m.content).includes('<pinned_file')));
});

// --- Session validator ordering ------------------------------------------------------------

function sampleEntries() {
  const log = newLog();
  log.append('system', { text: 'sys', templateVersion: log.header.promptTemplateVersion });
  log.append('user/input', { text: 'one' });
  log.append('llm/stream', { assistant: { text: 'two' } });
  log.append('user/input', { text: 'three' });
  return JSON.parse(JSON.stringify(log.entries()));
}

function assertRejected(entries, label) {
  const report = validateReplay(entries);
  assert.equal(report.ok, false, `${label}: validator must reject`);
  assert.ok(
    report.errors.some((e) => /non-contiguous seq|after session\/seal|duplicate/.test(e.message)),
    `${label}: ${JSON.stringify(report.errors)}`,
  );
}

test('D1 validator: intact sample log passes (baseline for the negative cases)', () => {
  assert.equal(validateReplay(sampleEntries()).ok, true);
});

test('D1 validator: duplicated seq is rejected', () => {
  const entries = sampleEntries();
  entries[3].seq = entries[2].seq;
  assertRejected(entries, 'duplicate seq');
});

test('D1 validator: an event line repeated verbatim is rejected', () => {
  const entries = sampleEntries();
  entries.splice(3, 0, structuredClone(entries[2]));
  assertRejected(entries, 'repeated event');
});

test('D1 validator: out-of-order events are rejected', () => {
  const entries = sampleEntries();
  [entries[2], entries[3]] = [entries[3], entries[2]];
  assertRejected(entries, 'swapped events');
});

test('D1 validator: gaps, wrong start seq and non-numeric seq are rejected', () => {
  const gap = sampleEntries();
  gap.splice(2, 1);
  assertRejected(gap, 'gap');

  const offset = sampleEntries().map((e, i) => (i === 0 ? e : { ...e, seq: e.seq + 1 }));
  assertRejected(offset, 'starts at 2');

  const stringSeq = sampleEntries();
  stringSeq[2].seq = String(stringSeq[2].seq);
  assertRejected(stringSeq, 'string seq');
});

test('D1 validator: a second header or events after session/seal are rejected', () => {
  const secondHeader = sampleEntries();
  secondHeader.push(structuredClone(secondHeader[0]));
  assertRejected(secondHeader, 'second header');

  const log = newLog();
  log.append('system', { text: 'sys' });
  log.append('user/input', { text: 'hi' });
  log.seal();
  const entries = JSON.parse(JSON.stringify(log.entries()));
  assert.equal(validateReplay(entries).ok, true);
  entries.push({ seq: entries.length, ts: entries.at(-1).ts, type: 'user/input', data: { text: 'late' } });
  assertRejected(entries, 'event after seal');
});

test('D1 validator: a corrupt on-disk log is rejected via SessionLog.open().validate()', () => {
  const log = newLog();
  log.append('system', { text: 'sys' });
  log.append('user/input', { text: 'hi' });
  log.append('llm/stream', { assistant: { text: 'yo' } });
  const lines = readLines(log.path);
  writeFileSync(log.path, [lines[0], lines[1], lines[2], lines[2], lines[3]].join('\n') + '\n');
  const report = SessionLog.open({ path: log.path }).validate();
  assert.equal(report.ok, false);
});

function readLines(path) {
  return readFileSync(path, 'utf8').split('\n').filter(Boolean);
}
