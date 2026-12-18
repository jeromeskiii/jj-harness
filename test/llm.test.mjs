import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RetryingLlmAdapter } from '../src/llm/retry.mjs';
import { MockLlmAdapter } from '../src/llm/adapters/mock.mjs';
import { LlmError, LLM_CODES } from '../src/llm/errors.mjs';
import { ReplayLlmAdapter, loadFixture } from '../src/llm/fixture.mjs';
import { collectStream } from '../src/loop/collect.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { SessionLog } from '../src/session/log.mjs';
import { deriveMessages, validateReplay } from '../src/session/derive.mjs';

function tempWs() {
  return mkdtempSync(join(tmpdir(), 'jjh-llm-'));
}

test('E1: retryable 429/5xx back off with jitter, cap attempts, and log failed attempts', async () => {
  const inner = new MockLlmAdapter({
    script: [
      { kind: 'stream', fail: { code: LLM_CODES.SERVER, status: 503 } },
      { kind: 'stream', fail: { code: LLM_CODES.RATE_LIMIT, status: 429 } },
      { kind: 'stream', text: 'recovered' },
    ],
  });
  const delays = [];
  const retries = [];
  const adapter = new RetryingLlmAdapter({
    inner,
    maxAttempts: 3,
    baseDelayMs: 100,
    maxDelayMs: 1000,
    random: () => 1,
    sleep: async (ms) => {
      delays.push(ms);
    },
    onRetry: (info) => retries.push(info),
  });
  const result = await collectStream(adapter, { signal: new AbortController().signal });
  assert.equal(result.text, 'recovered');
  assert.deepEqual(delays, [100, 200]);
  assert.equal(retries.length, 2);
  assert.equal(retries[0].code, LLM_CODES.SERVER);
  assert.equal(retries[1].code, LLM_CODES.RATE_LIMIT);
  assert.equal(retries.every((r) => r.willRetry), true);

  // jitter is bounded 50%..100%
  const delays2 = [];
  const adapterJitter = new RetryingLlmAdapter({
    inner: new MockLlmAdapter({
      script: [{ kind: 'stream', fail: { code: LLM_CODES.SERVER } }, { kind: 'stream', text: 'ok' }],
    }),
    baseDelayMs: 100,
    random: () => 0,
    sleep: async (ms) => delays2.push(ms),
  });
  await collectStream(adapterJitter, {});
  assert.deepEqual(delays2, [50]);

  const exhausted = new RetryingLlmAdapter({
    inner: new MockLlmAdapter({
      script: [
        { kind: 'stream', fail: { code: LLM_CODES.SERVER } },
        { kind: 'stream', fail: { code: LLM_CODES.SERVER } },
      ],
    }),
    maxAttempts: 2,
    sleep: async () => {},
    random: () => 1,
  });
  await assert.rejects(() => collectStream(exhausted, {}), (e) => e.code === LLM_CODES.SERVER);
});

test('E1/K1: stream drop before any tool_use retries without duplicating buffered text', async () => {
  const retries = [];
  const inner = new MockLlmAdapter({
    script: [
      { kind: 'stream', text: 'DISCARDED-ATTEMPT', fail: { code: LLM_CODES.STREAM_DROP, afterText: true } },
      { kind: 'stream', text: 'FINAL' },
    ],
  });
  const adapter = new RetryingLlmAdapter({
    inner,
    maxAttempts: 2,
    baseDelayMs: 10,
    random: () => 1,
    sleep: async () => {},
    onRetry: (r) => retries.push(r),
  });
  const res = await collectStream(adapter, {});
  assert.equal(res.text, 'FINAL');
  assert.equal(retries.length, 1);
  assert.equal(retries[0].reason, 'stream_drop_before_tool_use');
});

test('E1: stream drop after tool_use is a repair event, not a naive retry', async () => {
  const retries = [];
  const inner = new MockLlmAdapter({
    script: [
      {
        kind: 'stream',
        toolCalls: [{ id: 'c1', name: 'fs_read', argsRaw: '{"path":"a.txt"}' }],
        fail: { code: LLM_CODES.STREAM_DROP, afterToolUse: true },
      },
      { kind: 'stream', text: 'SHOULD-NOT-BE-CALLED' },
    ],
  });
  const adapter = new RetryingLlmAdapter({
    inner,
    maxAttempts: 3,
    sleep: async () => {},
    onRetry: (r) => retries.push(r),
  });
  const res = await collectStream(adapter, {});
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].argsRaw, '{"path":"a.txt"}');
  assert.equal(res.finishReason, 'error');
  assert.equal(res.error.code, LLM_CODES.STREAM_DROP_AFTER_TOOL_USE);
  assert.equal(inner.script.length, 1, 'second exchange untouched: no naive retry');
  assert.equal(retries.length, 1);
  assert.equal(retries[0].category, 'repair');
  assert.equal(retries[0].willRetry, false);
});

test('E1: fatal auth failure stops the loop and records why', async () => {
  const ws = tempWs();
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [{ kind: 'stream', fail: { code: LLM_CODES.AUTH, status: 401, message: 'bad key' } }],
    sessionPath: join(ws, 's.jsonl'),
  });
  const res = await rt.run({ text: 'hello' });
  assert.equal(res.ok, false);
  assert.equal(res.stopReason, 'llm_error');
  assert.equal(res.error.code, LLM_CODES.AUTH);
  const errorEvent = rt.session.find('llm/error')[0];
  assert.equal(errorEvent.data.code, LLM_CODES.AUTH);
  assert.equal(validatorOk(rt), true);
});

function validatorOk(rt) {
  return validateReplay(rt.session.entries()).ok;
}

test('E1/P2: context overflow routes to compaction once then continues (or stops on second overflow)', async () => {
  const ws = tempWs();
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [
      { kind: 'stream', text: 'first turn answer' },
      { kind: 'stream', fail: { code: LLM_CODES.CONTEXT_OVERFLOW, status: 400 } },
      { kind: 'summarize', summary: 'model summary of turn one' },
      { kind: 'stream', text: 'second turn answer after compaction' },
    ],
    sessionPath: join(ws, 's.jsonl'),
    contextWindow: 100000,
    compactionMargin: 1000,
    recentTurns: 1,
  });
  const first = await rt.run({ text: 'turn one', seal: false });
  assert.equal(first.ok, true);
  const second = await rt.run({ text: 'turn two', seal: false });
  assert.equal(second.ok, true);
  assert.equal(second.text, 'second turn answer after compaction');
  const compactions = rt.session.find('compaction');
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0].data.trigger, 'context_overflow');
  assert.equal(compactions[0].data.summary, 'model summary of turn one');
  assert.equal(compactions[0].data.atTurnBoundary, true);
  assert.ok(Array.isArray(compactions[0].data.postMessages));
  const errors = rt.session.find('llm/error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].data.code, LLM_CODES.CONTEXT_OVERFLOW);
  assert.equal(validateReplay(rt.session.entries()).ok, true);
  const derived = deriveMessages(rt.session.entries());
  assert.ok(derived.some((m) => String(m.content).includes('model summary of turn one')));

  // Second overflow without another compaction route is fatal.
  const ws2 = tempWs();
  const rt2 = createRuntime({
    workspaceRoot: ws2,
    provider: 'mock',
    script: [
      { kind: 'stream', text: 'first turn answer' },
      { kind: 'stream', fail: { code: LLM_CODES.CONTEXT_OVERFLOW } },
      { kind: 'summarize', summary: 'summary one' },
      { kind: 'stream', fail: { code: LLM_CODES.CONTEXT_OVERFLOW } },
    ],
    sessionPath: join(ws2, 's.jsonl'),
    contextWindow: 100000,
    compactionMargin: 1000,
    recentTurns: 1,
  });
  await rt2.run({ text: 'turn one', seal: false });
  const over = await rt2.run({ text: 'turn two', seal: false });
  assert.equal(over.ok, false);
  assert.equal(over.error.code, LLM_CODES.CONTEXT_OVERFLOW);
  assert.equal(rt2.session.find('compaction').length, 1);
  assert.equal(rt2.session.find('llm/error').length, 2);
});

test('E1: schema validation failure gets exactly one repair round-trip, then typed tool error', async () => {
  const ws = tempWs();
  writeFileSync(join(ws, 'reply.txt'), 'pong');
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [
      { kind: 'stream', toolCalls: [{ id: 'c1', name: 'fs_read', argsRaw: '{"path":' }] },
      { kind: 'repair', argsRaw: '{"path":"reply.txt"}' },
      { kind: 'stream', text: 'repair worked' },
    ],
    sessionPath: join(ws, 's.jsonl'),
  });
  const res = await rt.run({ text: 'read it' });
  assert.equal(res.ok, true);
  const repair = rt.session.find('tool/repair');
  assert.equal(repair.length, 1);
  assert.equal(repair[0].data.accepted, true);
  const toolResult = rt.session.find('tool/result')[0].data;
  assert.equal(toolResult.isError, false);
  assert.match(toolResult.content, /pong/);
  assert.equal(validateReplay(rt.session.entries()).ok, true);

  // Repair still invalid -> one repair, typed error, tool not executed.
  const ws2 = tempWs();
  const rt2 = createRuntime({
    workspaceRoot: ws2,
    provider: 'mock',
    script: [
      { kind: 'stream', toolCalls: [{ id: 'c1', name: 'fs_read', argsRaw: '{}' }] },
      { kind: 'repair', argsRaw: '{"wrong":true}' },
      { kind: 'stream', text: 'gave up' },
    ],
    sessionPath: join(ws2, 's.jsonl'),
  });
  const res2 = await rt2.run({ text: 'read' });
  assert.equal(res2.ok, true);
  assert.equal(rt2.session.find('tool/repair').length, 1);
  assert.equal(rt2.session.find('tool/repair')[0].data.accepted, false);
  const failed = rt2.session.find('tool/result')[0].data;
  assert.equal(failed.isError, true);
  assert.match(failed.content, /TOOL_SCHEMA_INVALID/);
  assert.equal(rt2.session.find('fs/write').length, 0);
});

test('K1: cache series freezes system prefix + sorted tool schemas; cache hit rate logged', async () => {
  const ws = tempWs();
  writeFileSync(join(ws, 'a.txt'), 'hello');
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [
      {
        kind: 'stream',
        toolCalls: [{ id: 'c1', name: 'fs_read', argsRaw: JSON.stringify({ path: 'a.txt' }) }],
        usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 60, cacheWriteTokens: 20 },
      },
      {
        kind: 'stream',
        text: 'done',
        usage: { inputTokens: 120, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ],
    sessionPath: join(ws, 's.jsonl'),
  });
  await rt.run({ text: 'read a' });
  const series = rt.session.find('cache/series');
  assert.equal(series.length, 1, 'system prefix + tool schemas must not be re-emitted each step');
  assert.equal(series[0].data.frozen, true);
  assert.ok(series[0].data.cacheBreakpoints.length >= 2);
  assert.equal(rt.session.find('system').length, 1);
  const requests = rt.session.find('llm/request');
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0].data.payloadHash, requests[1].data.payloadHash);
  assert.equal(requests[0].data.toolsHash, requests[1].data.toolsHash);
  const usage = rt.session.find('cache/usage');
  assert.equal(usage.length, 2);
  assert.equal(usage[0].data.cacheReadTokens, 60);
  assert.equal(usage[0].data.hitRate, 0.6);
  assert.equal(usage[1].data.hitRate, 0);
  // State changes are appended as deltas, never rewriting the system message.
  const deltaLog = SessionLog.create({ path: join(ws, 'delta.jsonl'), workspaceRoot: ws, redact: (v) => v });
  deltaLog.append('system', { text: 'FROZEN SYSTEM' });
  deltaLog.append('user/input', { text: 'hi' });
  deltaLog.append('context/delta', { text: 'cwd changed' });
  const msgs = deriveMessages(deltaLog.entries());
  assert.equal(msgs[0].content, 'FROZEN SYSTEM');
  assert.match(msgs[2].content, /<context_delta>\ncwd changed\n<\/context_delta>/);
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('K3: replay adapter fails closed on derivation mismatch and template version change; secrets scrubbed at capture', () => {
  const fixture = loadFixture(new URL('../fixtures/week1-hello.jsonl', import.meta.url).pathname);
  assert.throws(
    () => new ReplayLlmAdapter({ fixture, promptTemplateVersion: 'different-template' }),
    (e) => e instanceof LlmError && e.code === LLM_CODES.FIXTURE_TEMPLATE_MISMATCH,
  );
  const badFixture = JSON.parse(JSON.stringify(fixture));
  badFixture.exchanges[0].requestHash = 'deadbeef';
  const replay = new ReplayLlmAdapter({ fixture: badFixture, promptTemplateVersion: fixture.header.promptTemplateVersion });
  // async generator errors surface on iteration
  return assert.rejects(async () => {
    for await (const _ of replay.stream({ requestHash: 'not-deadbeef' })) {
      /* noop */
    }
  }, (e) => e.code === LLM_CODES.FIXTURE_DERIVATION_MISMATCH);
});

test('K3: recording scrubs secrets at capture in fixtures', async () => {
  const ws = tempWs();
  const secret = 'sk-recordedsecret12345';
  const fixture = join(ws, 'fixture.jsonl');
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [{ kind: 'stream', text: `the key is ${secret} and mail a@b.com` }],
    sessionPath: join(ws, 's.jsonl'),
    recordFixturePath: fixture,
    apiKey: secret,
    prompt: 'say secret',
  });
  await rt.run({ text: 'say secret' });
  const fixtureText = readFileSync(fixture, 'utf8');
  assert.ok(!fixtureText.includes(secret));
  assert.ok(!fixtureText.includes('a@b.com'));
  assert.match(fixtureText, /REDACTED/);
  const logText = readFileSync(rt.session.path, 'utf8');
  assert.ok(!logText.includes(secret));
});
