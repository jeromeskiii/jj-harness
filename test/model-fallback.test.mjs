// C3: model fallback chain — retries stay per model, failures switch to the next model and stick.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './tmp-helper.mjs';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { FallbackLlmAdapter, isFallbackError } from '../src/llm/fallback.mjs';
import { LlmError, LLM_CODES } from '../src/llm/errors.mjs';
import { collectStream } from '../src/loop/collect.mjs';
import { Config, ConfigError, validateFallbackModels } from '../src/runtime/config.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { main, EXIT } from '../src/cli/main.mjs';

function fakeTarget(model, behavior = {}) {
  const calls = { stream: [], summarize: [], repairToolArgs: [] };
  return {
    model,
    calls,
    inner: {
      async *stream(request) {
        calls.stream.push(request);
        if (behavior.stream) return yield* behavior.stream(request);
        yield { type: 'text_delta', text: `${model}-text` };
        yield { type: 'finish', reason: 'stop' };
      },
      async summarize(request) {
        calls.summarize.push(request);
        if (behavior.summarize) return behavior.summarize(request);
        return `${model}-summary`;
      },
      async repairToolArgs(request) {
        calls.repairToolArgs.push(request);
        if (behavior.repair) return behavior.repair(request);
        return `${model}-args`;
      },
    },
  };
}

function sse(chunks) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('C3: a failing primary switches to the next model, discards its partial output, and stays switched', async () => {
  const primary = fakeTarget('primary', {
    async *stream() {
      yield { type: 'text_delta', text: 'PRIMARY PARTIAL' };
      throw new LlmError(LLM_CODES.RATE_LIMIT, 'rate limited', { status: 429 });
    },
  });
  const backup = fakeTarget('backup');
  const fallbacks = [];
  const adapter = new FallbackLlmAdapter({ targets: [primary, backup], onFallback: (info) => fallbacks.push(info) });
  assert.equal(adapter.currentModel(), 'primary');

  const first = await collectStream(adapter, { messages: [], model: 'primary' });
  assert.equal(first.text, 'backup-text', 'partial text from the failed model is not duplicated');
  assert.equal(adapter.currentModel(), 'backup');
  assert.equal(primary.calls.stream[0].model, 'primary');
  assert.equal(backup.calls.stream[0].model, 'backup');
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].from, 'primary');
  assert.equal(fallbacks[0].to, 'backup');
  assert.equal(fallbacks[0].code, LLM_CODES.RATE_LIMIT);
  assert.equal(fallbacks[0].status, 429);

  const second = await collectStream(adapter, { messages: [], model: 'primary' });
  assert.equal(second.text, 'backup-text');
  assert.equal(primary.calls.stream.length, 1, 'primary is not retried after the switch');
  assert.equal(backup.calls.stream.length, 2);
});

test('C3: auth, abort, context-overflow and exhausted chains do not hide the error', async () => {
  for (const code of [LLM_CODES.AUTH, LLM_CODES.ABORTED, LLM_CODES.CONTEXT_OVERFLOW]) {
    const primary = fakeTarget('primary', {
      async *stream() {
        throw new LlmError(code, `fail ${code}`);
      },
    });
    const backup = fakeTarget('backup');
    const fallbacks = [];
    const adapter = new FallbackLlmAdapter({ targets: [primary, backup], onFallback: (i) => fallbacks.push(i) });
    await assert.rejects(() => collectStream(adapter, {}), (err) => err.code === code);
    assert.equal(fallbacks.length, 0, `${code} is not a fallback trigger`);
    assert.equal(backup.calls.stream.length, 0);
  }
  assert.equal(isFallbackError(new LlmError(LLM_CODES.SERVER, 'x'), new AbortController().signal), true);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(isFallbackError(new LlmError(LLM_CODES.SERVER, 'x'), aborted.signal), false);
  assert.equal(isFallbackError(new LlmError(LLM_CODES.INVALID_REQUEST, 'no vision')), true);
  assert.equal(isFallbackError(new LlmError(LLM_CODES.CONTEXT_OVERFLOW, 'too long')), false);

  const a = fakeTarget('a', {
    async *stream() {
      throw new LlmError(LLM_CODES.SERVER, 'a down', { status: 503 });
    },
  });
  const b = fakeTarget('b', {
    async *stream() {
      throw new LlmError(LLM_CODES.SERVER, 'b down', { status: 503 });
    },
  });
  const fallbacks = [];
  const chain = new FallbackLlmAdapter({ targets: [a, b], onFallback: (i) => fallbacks.push(i) });
  await assert.rejects(() => collectStream(chain, {}), (err) => err.message === 'b down');
  assert.equal(fallbacks.length, 1);
  assert.equal(chain.currentModel(), 'b');
});

test('C3: summarize and repairToolArgs follow the chain and stick to the model that answered', async () => {
  const primary = fakeTarget('primary', {
    summarize: async () => {
      throw new LlmError(LLM_CODES.SERVER, 'summarizer overloaded', { status: 503 });
    },
  });
  const backup = fakeTarget('backup');
  const fallbacks = [];
  const adapter = new FallbackLlmAdapter({ targets: [primary, backup], onFallback: (i) => fallbacks.push(i) });
  assert.equal(await adapter.summarize({ messages: [] }), 'backup-summary');
  assert.equal(adapter.currentModel(), 'backup');
  assert.equal(fallbacks.length, 1);
  assert.equal(primary.calls.summarize.length, 1);
  assert.equal(backup.calls.summarize.length, 1);
  assert.equal(await adapter.repairToolArgs({ toolName: 'x' }), 'backup-args');
  assert.equal(primary.calls.repairToolArgs.length, 0, 'later calls go straight to the active model');
  assert.equal(backup.calls.repairToolArgs.length, 1);
});

test('C3: config resolves fallback models from options, env, and user config, deduping the primary', () => {
  const ws = makeTempDir('jjh-fallback-cfg-');
  const base = { workspaceRoot: ws, provider: 'mock', model: 'primary', configPath: null, lenientJjBin: true };
  assert.deepEqual(Config.load(base).fallbackModels, []);
  assert.deepEqual(
    Config.load({ ...base, fallbackModels: ['primary', 'a', 'b,a'] }).fallbackModels,
    ['a', 'b'],
    'primary and duplicate ids are dropped',
  );
  assert.deepEqual(
    Config.load({ ...base, env: { ...process.env, JJH_FALLBACK_MODELS: 'x, y' } }).fallbackModels,
    ['x', 'y'],
  );
  const cfgPath = join(ws, 'config.json');
  writeFileSync(cfgPath, JSON.stringify({ fallbackModels: ['c', 'd'] }));
  assert.deepEqual(Config.load({ ...base, configPath: cfgPath, env: {} }).fallbackModels, ['c', 'd']);
  assert.throws(() => validateFallbackModels([]), ConfigError);
  assert.throws(() => validateFallbackModels(['   ']), ConfigError);
  assert.throws(() => validateFallbackModels(42), ConfigError);
  assert.throws(
    () =>
      Config.load({
        ...base,
        lenientJjBin: false,
        provider: 'venice',
        apiKey: 'k',
        model: 'gpt-4o-mini',
        fallbackModels: ['mystery-model'],
        maxCostUsd: 1,
        env: {},
      }),
    (err) => err.code === 'COST_PRICING_UNKNOWN' && /fallback model "mystery-model"/.test(err.message),
  );
});

test('C3: CLI rejects an empty fallback value and does not break the default path', async () => {
  const out = [];
  const io = { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => out.push(s) }, stdin: { isTTY: false } };
  const code = await main(['run', '-p', 'hi', '--provider', 'mock', '--fallback-model', '--config', 'none'], io);
  assert.equal(code, EXIT.USAGE);
  assert.match(out.join(''), /--fallback-model/);
});

test('C3: a live provider runs on the fallback model after the primary is rate limited, and logs it', async () => {
  const ws = makeTempDir('jjh-fallback-live-');
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (body.model === 'primary-model') return new Response('rate limited', { status: 429 });
    return sse([
      'data: {"choices":[{"delta":{"content":"backup says hi"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n',
      'data: [DONE]\n\n',
    ]);
  };
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'venice',
    apiKey: 'venice-key',
    model: 'primary-model',
    fallbackModels: ['backup-model'],
    maxAttempts: 2,
    baseDelayMs: 1,
    sleep: async () => {},
    fetchImpl,
    sessionPath: join(ws, 's.jsonl'),
  });
  const res = await rt.run({ text: 'hello' });
  assert.equal(res.ok, true);
  assert.equal(res.text, 'backup says hi');
  assert.deepEqual(bodies.map((b) => b.model), ['primary-model', 'primary-model', 'backup-model']);
  const retries = rt.session.find('llm/retry');
  assert.equal(retries.length, 2, 'both attempts on the primary are retried before switching');
  const fallbacks = rt.session.find('llm/fallback');
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].data.from, 'primary-model');
  assert.equal(fallbacks[0].data.to, 'backup-model');
  assert.equal(fallbacks[0].data.code, LLM_CODES.RATE_LIMIT);
  const usage = rt.session.find('cache/usage');
  assert.equal(usage.at(-1).data.model, 'backup-model', 'usage is priced against the model that answered');
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});
