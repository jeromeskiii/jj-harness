import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './tmp-helper.mjs';
import { join } from 'node:path';

import { SessionLog } from '../src/session/log.mjs';
import {
  DERIVE_VERSION,
  deriveMessages,
  deriveV1,
  payloadFingerprint,
  validateReplay,
  DeriveError,
} from '../src/session/derive.mjs';
import { repairToolPairing, findDanglingToolCalls } from '../src/session/repair.mjs';
import { applyRetention, RETENTION, DAY_MS } from '../src/session/retention.mjs';

function makeLog({ now, pinned = false } = {}) {
  const path = join(makeTempDir('jjh-session-'), 'session.jsonl');
  return SessionLog.create({
    path,
    workspaceRoot: '/tmp/ws',
    model: 'mock',
    pinned,
    now: now ?? (() => new Date('2026-12-01T00:00:00.000Z')),
    redact: (v) => v,
  });
}

test('D1: session log is append-only JSONL with deriveVersion header', () => {
  const log = makeLog();
  assert.equal(log.header.deriveVersion, DERIVE_VERSION);
  log.append('system', { text: 'sys', templateVersion: log.header.promptTemplateVersion });
  log.append('user/input', { text: 'hi' });
  log.append('llm/stream', { assistant: { text: 'hello', toolCalls: [] }, usage: null });
  const reopened = SessionLog.open({ path: log.path });
  assert.equal(reopened.header.deriveVersion, DERIVE_VERSION);
  assert.equal(reopened.events.length, 3);
  assert.equal(reopened.events[0].seq, 1);
  const messages = deriveMessages(reopened.entries());
  assert.deepEqual(messages, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ]);
});

test('D1: derive is versioned and unknown versions fail', () => {
  const log = makeLog();
  log.header.deriveVersion = 999;
  assert.throws(() => deriveMessages(log.entries()), (err) => err instanceof DeriveError && err.code === 'UNSUPPORTED_DERIVE_VERSION');
});

test('D1: tool calls carry raw JSON arg strings and tool results pair by id', () => {
  const log = makeLog();
  log.append('system', { text: 'sys' });
  log.append('user/input', { text: 'read' });
  log.append('llm/stream', {
    assistant: { text: '', toolCalls: [{ id: 'c1', name: 'fs_read', argsRaw: '{"path":"a.txt"}' }] },
  });
  log.append('tool/result', { toolCallId: 'c1', name: 'fs_read', content: '{"ok":true}', isError: false });
  const messages = deriveMessages(log.entries());
  assert.equal(messages[2].toolCalls[0].argsRaw, '{"path":"a.txt"}');
  assert.equal(messages[3].role, 'tool');
  assert.equal(messages[3].toolCallId, 'c1');
});

test('D1: compaction events carry payload snapshots and derive uses them', () => {
  const log = makeLog();
  log.append('system', { text: 'sys' });
  log.append('user/input', { text: 'old' });
  log.append('llm/stream', { assistant: { text: 'old answer' } });
  const pre = deriveMessages(log.entries());
  const postMessages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '<compaction_summary>\nsummary\n</compaction_summary>' },
    { role: 'user', content: 'recent' },
  ];
  log.append('compaction', {
    summary: 'summary',
    postMessages,
    preMessagesHash: payloadFingerprint(pre),
    postMessagesHash: payloadFingerprint(postMessages),
  });
  const derived = deriveMessages(log.entries());
  assert.deepEqual(derived, postMessages);
  const report = validateReplay(log.entries());
  assert.equal(report.ok, true, JSON.stringify(report.errors));

  // Perturb the snapshot: validator must fail.
  const entries = log.entries();
  const compaction = entries.find((e) => e.type === 'compaction');
  compaction.data.postMessages[1].content = '<compaction_summary>\nPERTURBED\n</compaction_summary>';
  const perturbed = validateReplay(entries);
  assert.equal(perturbed.ok, false);
  assert.ok(perturbed.errors.some((e) => e.message.includes('compaction snapshot mismatch')));
});

test('D1: replay validator passes an intact log and fails on a perturbed log or derive', () => {
  const log = makeLog();
  log.append('system', { text: 'sys', templateVersion: log.header.promptTemplateVersion });
  log.append('user/input', { text: 'hi' });
  const messages1 = deriveMessages(log.entries());
  const payloadHash = payloadFingerprint(messages1);
  log.append('llm/request', { payloadHash, toolsHash: 'th', templateVersion: log.header.promptTemplateVersion });
  log.append('llm/stream', { assistant: { text: 'hello' } });
  log.append('tool/call', { toolCallId: 'c1', name: 'fs_read', argsRaw: '{}' });
  log.append('tool/result', { toolCallId: 'c1', name: 'fs_read', content: '{"x":1}', isError: false });
  const messages2 = deriveMessages(log.entries());
  const payloadHash2 = payloadFingerprint(messages2);
  log.append('llm/request', { payloadHash: payloadHash2, toolsHash: 'th', templateVersion: log.header.promptTemplateVersion });
  log.seal();
  const entries = log.entries();
  for (const e of entries) {
    if (e.type === 'llm/request') {
      e.data.requestHash = requestFingerprint({
        templateVersion: e.data.templateVersion,
        toolsHash: e.data.toolsHash,
        payloadHash: e.data.payloadHash,
      });
    }
  }
  assert.equal(validateReplay(entries).ok, true);

  // Perturb a log event body after the fact: re-derived payload diverges.
  const tampered = JSON.parse(JSON.stringify(entries));
  tampered.find((e) => e.type === 'tool/result').data.content = '{"x":999}';
  const tamperedReport = validateReplay(tampered);
  assert.equal(tamperedReport.ok, false);
  assert.ok(tamperedReport.errors.some((e) => e.message.includes('payload fingerprint mismatch')));

  // Deliberately perturbed derive implementation fails the validator.
  const perturbedDerive = (items) => {
    const msgs = deriveV1(items);
    if (msgs[0]) msgs[0] = { ...msgs[0], content: `${msgs[0].content} (perturbed)` };
    return msgs;
  };
  const deriveReport = validateReplay(entries, { derive: perturbedDerive });
  assert.equal(deriveReport.ok, false);
});

import { requestFingerprint } from '../src/session/derive.mjs';

test('K2: repairToolPairing synthesizes an aborted tool_result for dangling calls', () => {
  const log = makeLog();
  log.append('system', { text: 'sys' });
  log.append('user/input', { text: 'run' });
  log.append('llm/stream', {
    assistant: { text: '', toolCalls: [{ id: 'call_x', name: 'process_exec', argsRaw: '{"argv":["node","-e","1"]}' }] },
  });
  log.append('tool/call', { toolCallId: 'call_x', name: 'process_exec', argsRaw: '{"argv":["node","-e","1"]}' });
  assert.equal(findDanglingToolCalls(log.entries()).length, 1);
  const synthesized = repairToolPairing(log);
  assert.equal(synthesized.length, 1);
  assert.equal(synthesized[0].data.synthesized, true);
  assert.equal(synthesized[0].data.aborted, true);
  assert.equal(synthesized[0].data.isError, true);
  assert.equal(findDanglingToolCalls(log.entries()).length, 0);
  const messages = deriveMessages(log.entries());
  const toolMsg = messages.find((m) => m.role === 'tool');
  assert.equal(toolMsg.aborted, true);
  assert.match(toolMsg.content, /TOOL_ABORTED/);
  // idempotent
  assert.equal(repairToolPairing(log).length, 0);
});

test('D1: SessionLog.create refuses to overwrite an existing session file', () => {
  const path = join(makeTempDir('jjh-session-'), 'session.jsonl');
  SessionLog.create({ path, workspaceRoot: '/tmp/ws', redact: (v) => v });
  assert.throws(
    () => SessionLog.create({ path, workspaceRoot: '/tmp/ws', redact: (v) => v }),
    (err) => err.code === 'SESSION_EXISTS',
  );
});

test('D1 retention: 7d raw streams, 30d tool results, 1y skeleton, 90d pin expiry', () => {
  const created = Date.parse('2026-01-01T00:00:00.000Z');
  const header = {
    type: 'header',
    version: 1,
    deriveVersion: DERIVE_VERSION,
    promptTemplateVersion: 'jjh-prompt-1',
    sessionId: 's1',
    createdAt: new Date(created).toISOString(),
    workspaceRoot: '/tmp/ws',
    model: 'mock',
    pinned: false,
    toolsHash: 'th',
  };
  const ts = (days) => new Date(created + days * DAY_MS).toISOString();
  const entries = [
    header,
    { seq: 1, ts: ts(32), type: 'llm/stream', data: { assistant: { text: 'kept' }, rawStream: [{ type: 'text_delta', text: 'x' }] } },
    { seq: 2, ts: ts(32), type: 'tool/result', data: { toolCallId: 'c1', name: 'fs_read', content: 'hello', isError: false } },
    { seq: 3, ts: ts(9), type: 'tool/result', data: { toolCallId: 'c2', name: 'fs_read', content: 'old output', isError: false } },
    { seq: 4, ts: ts(9), type: 'llm/request', data: { payloadHash: 'h' } },
    { seq: 5, ts: ts(38), type: 'llm/stream', data: { assistant: { text: 'new' }, rawStream: [{ type: 'text_delta', text: 'y' }] } },
  ];
  // Apply retention as of 40 days after creation.
  const report = applyRetention(entries, { now: created + 40 * DAY_MS });
  assert.equal(report.summary.scrubbedStreams, 1); // 8d stream scrubbed; 2d stream kept
  assert.equal(report.summary.scrubbedToolResults, 1); // 31d tool result scrubbed; 8d kept
  const byType = report.entries.slice(1);
  assert.equal(byType[0].data.rawStream.scrubbed, true);
  assert.equal(byType[0].data.assistant.text, 'kept'); // skeleton kept
  assert.equal(byType[1].data.content, 'hello'); // 8d < 30d kept
  assert.equal(byType[2].data.contentScrubbed, true);
  assert.equal(byType[0].data.bodyScrubbed, true);
  // At 400d the old request skeleton is scrubbed while recent events remain.
  const later = applyRetention(entries, { now: created + 400 * DAY_MS });
  const oldReq = later.entries.find((e) => e.type === 'llm/request');
  assert.equal(oldReq.data.scrubbedAfterRetention, true);
  // Pinned session keeps bodies past 7d/30d but expires at 90d.
  const pinnedEntries = entries.map((e, i) => (i === 0 ? { ...e, pinned: true } : e));
  const pinnedReport = applyRetention(pinnedEntries, { now: created + 40 * DAY_MS });
  assert.equal(pinnedReport.summary.scrubbedStreams, 0);
  assert.equal(pinnedReport.summary.scrubbedToolResults, 0);
  const expired = applyRetention(pinnedEntries, { now: created + 100 * DAY_MS });
  assert.equal(expired.summary.pinExpired, true);
  assert.equal(expired.header.pinned, false);
  assert.equal(expired.summary.scrubbedToolResults, 2);
});
