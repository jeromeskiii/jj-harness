import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './tmp-helper.mjs';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { RetryingLlmAdapter } from '../src/llm/retry.mjs';
import { MockLlmAdapter } from '../src/llm/adapters/mock.mjs';
import { AnthropicMessagesAdapter, toAnthropicMessages } from '../src/llm/adapters/anthropic.mjs';
import { LlmError, LLM_CODES } from '../src/llm/errors.mjs';
import { ReplayLlmAdapter, loadFixture } from '../src/llm/fixture.mjs';
import { collectStream } from '../src/loop/collect.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { CACHE_BREAKPOINTS } from '../src/runtime/prompts.mjs';
import { SessionLog } from '../src/session/log.mjs';
import { deriveMessages, validateReplay } from '../src/session/derive.mjs';

function tempWs() {
  return makeTempDir('jjh-llm-');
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

test('E1: summarize/repair forward the AbortSignal and refuse an already-aborted call', async () => {
  const { OpenAiCompatibleAdapter } = await import('../src/llm/adapters/openai.mjs');
  let seen;
  const adapter = new OpenAiCompatibleAdapter({
    apiKey: 'x',
    model: 'm',
    fetchImpl: async (url, opts) => {
      seen = opts;
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
  });
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => adapter.summarize({ messages: [{ role: 'user', content: 'hi' }], signal: aborted.signal }),
    (e) => e.code === LLM_CODES.ABORTED,
  );
  assert.equal(seen.signal, aborted.signal, 'summarize must forward the signal to fetch');

  // The retry wrapper short-circuits an already-aborted call instead of reaching the inner adapter.
  const mock = new MockLlmAdapter({ script: [{ kind: 'summarize', summary: 'should not run' }] });
  const retrying = new RetryingLlmAdapter({ inner: mock, sleep: async () => {} });
  await assert.rejects(
    () => retrying.summarize({ signal: aborted.signal }),
    (e) => e.code === LLM_CODES.ABORTED,
  );
  assert.equal(mock.script.length, 1, 'an aborted call must not reach the inner adapter');
});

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

function sseBody(events) {
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}

function sseResponse(events, { status = 200 } = {}) {
  return new Response(sseBody(events), {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('D2/K1: Anthropic adapter maps Messages SSE, wires cache breakpoints, and round-trips thinking', async () => {
  const captured = [];
  const adapter = new AnthropicMessagesAdapter({
    apiKey: 'anth-test-key',
    model: 'claude-sonnet-5-5',
    fetchImpl: async (url, init) => {
      captured.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return sseResponse([
        [
          'message_start',
          {
            type: 'message_start',
            message: {
              usage: {
                input_tokens: 40,
                cache_read_input_tokens: 60,
                cache_creation_input_tokens: 20,
                output_tokens: 1,
              },
            },
          },
        ],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_1' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Reading' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 1 }],
        [
          'content_block_start',
          { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'fs_read', input: {} } },
        ],
        ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"a.txt"}' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 2 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 18 } }],
        ['message_stop', { type: 'message_stop' }],
      ]);
    },
  });

  const collected = await collectStream(adapter, {
    messages: [
      { role: 'system', content: 'FROZEN SYSTEM' },
      { role: 'user', content: 'read a' },
    ],
    tools: [
      { name: 'fs_read', description: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'fs_write', description: 'write', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    ],
    cacheBreakpoints: CACHE_BREAKPOINTS,
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(captured[0].headers['x-api-key'], 'anth-test-key');
  assert.equal(captured[0].headers['anthropic-version'], '2026-10-21');
  assert.equal(captured[0].body.stream, true);
  assert.deepEqual(captured[0].body.system, [
    { type: 'text', text: 'FROZEN SYSTEM', cache_control: { type: 'ephemeral', ttl: '1h' } },
  ]);
  assert.equal(captured[0].body.tools[0].cache_control, undefined);
  assert.deepEqual(captured[0].body.tools[1].cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.equal(captured[0].body.tools[1].input_schema.properties.path.type, 'string');
  assert.deepEqual(captured[0].body.messages, [{ role: 'user', content: [{ type: 'text', text: 'read a' }] }]);

  assert.equal(collected.text, 'Reading');
  assert.equal(collected.toolCalls.length, 1);
  assert.equal(collected.toolCalls[0].id, 'toolu_1');
  assert.equal(collected.toolCalls[0].name, 'fs_read');
  assert.equal(collected.toolCalls[0].argsRaw, '{"path":"a.txt"}');
  assert.equal(collected.finishReason, 'tool_calls');
  assert.deepEqual(collected.usage, {
    inputTokens: 120,
    outputTokens: 18,
    cacheReadTokens: 60,
    cacheWriteTokens: 20,
  });
  assert.deepEqual(collected.assistantBlocks, [
    { type: 'thinking', thinking: 'plan', signature: 'sig_1' },
    { type: 'text', text: 'Reading' },
    { type: 'tool_use', id: 'toolu_1', name: 'fs_read', input: { path: 'a.txt' } },
  ]);

  const converted = toAnthropicMessages([
    { role: 'system', content: 'FROZEN SYSTEM' },
    { role: 'user', content: 'read a' },
    {
      role: 'assistant',
      content: 'Reading',
      toolCalls: [{ id: 'toolu_1', name: 'fs_read', argsRaw: '{"path":"a.txt"}' }],
      providerContent: collected.assistantBlocks,
    },
    { role: 'tool', toolCallId: 'toolu_1', content: 'hello', isError: false },
  ]);
  assert.equal(converted.system, 'FROZEN SYSTEM');
  assert.deepEqual(converted.messages[1].content, collected.assistantBlocks);
  assert.equal(converted.messages[2].content[0].type, 'tool_result');
  assert.equal(converted.messages[2].content[0].tool_use_id, 'toolu_1');
});

test('E1: Anthropic adapter maps auth, rate-limit, server, and context errors', async () => {
  const cases = [
    { status: 401, body: '{"error":{"type":"authentication_error"}}', code: LLM_CODES.AUTH },
    { status: 429, body: '{"error":{"type":"rate_limit_error"}}', code: LLM_CODES.RATE_LIMIT },
    { status: 529, body: '{"error":{"type":"overloaded_error"}}', code: LLM_CODES.SERVER },
    { status: 400, body: '{"error":{"message":"prompt is too long"}}', code: LLM_CODES.CONTEXT_OVERFLOW },
  ];
  for (const c of cases) {
    const adapter = new AnthropicMessagesAdapter({
      apiKey: 'x',
      model: 'claude-sonnet-5-5',
      fetchImpl: async () => new Response(c.body, { status: c.status }),
    });
    await assert.rejects(() => collectStream(adapter, { messages: [{ role: 'user', content: 'hi' }] }), (e) => e.code === c.code);
  }
});

test('D2: Anthropic runtime turn preserves providerContent and validates replay', async () => {
  const ws = tempWs();
  writeFileSync(join(ws, 'a.txt'), 'hello-anthropic');
  let step = 0;
  const bodies = [];
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'anthropic',
    apiKey: 'anth-runtime-key',
    model: 'claude-sonnet-5-5',
    sessionPath: join(ws, 's.jsonl'),
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      step += 1;
      if (step === 1) {
        return sseResponse([
          ['message_start', { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } }],
          [
            'content_block_start',
            { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
          ],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'need file' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_rt' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 0 }],
          [
            'content_block_start',
            {
              type: 'content_block_start',
              index: 1,
              content_block: { type: 'tool_use', id: 'toolu_rt', name: 'fs_read', input: {} },
            },
          ],
          [
            'content_block_delta',
            { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a.txt"}' } },
          ],
          ['content_block_stop', { type: 'content_block_stop', index: 1 }],
          ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } }],
          ['message_stop', { type: 'message_stop' }],
        ]);
      }
      return sseResponse([
        ['message_start', { type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 8, output_tokens: 1 } } }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }],
        ['message_stop', { type: 'message_stop' }],
      ]);
    },
  });
  const res = await rt.run({ text: 'read a.txt' });
  assert.equal(res.ok, true);
  assert.equal(res.text, 'done');
  assert.equal(rt.inner.kind, 'anthropic');
  assert.equal(bodies.length, 2);
  assert.ok(bodies[0].system[0].cache_control);
  const secondAssistant = bodies[1].messages.find((m) => m.role === 'assistant');
  assert.equal(secondAssistant.content[0].type, 'thinking');
  assert.equal(secondAssistant.content[0].signature, 'sig_rt');
  assert.equal(secondAssistant.content[1].type, 'tool_use');
  const derived = deriveMessages(rt.session.entries());
  assert.ok(derived.some((m) => m.role === 'assistant' && m.providerContent?.[0]?.signature === 'sig_rt'));
  assert.match(rt.session.find('tool/result')[0].data.content, /hello-anthropic/);
  assert.equal(validateReplay(rt.session.entries()).ok, true);
  const usage = rt.session.find('cache/usage');
  assert.equal(usage[1].data.cacheReadTokens, 8);
});
