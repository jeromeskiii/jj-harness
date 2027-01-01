// C1: parallel tool-call batches — gates stay ordered, calls overlap, results record in source order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from './tmp-helper.mjs';
import { createToolRegistry } from '../src/tools/registry.mjs';
import { runToolBatch } from '../src/loop/tool-batch.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function recordingSession() {
  const events = [];
  return {
    events,
    append(type, data = {}) {
      const event = { seq: events.length + 1, type, data };
      events.push(event);
      return event;
    },
  };
}

function stubHooks({ beforeTool } = {}) {
  return {
    beforeTool: beforeTool ?? (async () => ({ allowed: true })),
    afterTool: async (ctx) => ({
      content: `<tool_result tool="${ctx.call.name}" call="${ctx.toolCallId}">${JSON.stringify(ctx.result)}</tool_result>`,
      meta: {},
      ui: { summary: `${ctx.call.name}: done` },
    }),
  };
}

function call(id, name, args = {}) {
  return { id, name, argsRaw: JSON.stringify(args) };
}

function batchArgs(overrides = {}) {
  return {
    session: recordingSession(),
    llm: { repairToolArgs: async () => null },
    tools: null,
    hooks: stubHooks(),
    config: { toolConcurrency: 4 },
    fs: {},
    process: {},
    turn: 1,
    step: 1,
    toolCalls: [],
    signal: undefined,
    ...overrides,
  };
}

test('C1: allowed calls in one batch execute concurrently; events keep source order', async () => {
  const gates = [deferred(), deferred()];
  const started = [];
  const tools = createToolRegistry([
    {
      name: 'alpha',
      description: 'a',
      parameters: { type: 'object', properties: {} },
      async execute() {
        started.push('alpha');
        await gates[0].promise;
        return { value: 'A' };
      },
    },
    {
      name: 'beta',
      description: 'b',
      parameters: { type: 'object', properties: {} },
      async execute() {
        started.push('beta');
        await gates[1].promise;
        return { value: 'B' };
      },
    },
  ]);
  const session = recordingSession();
  const pending = runToolBatch(
    batchArgs({
      session,
      tools,
      toolCalls: [call('c1', 'alpha'), call('c2', 'beta')],
    }),
  );
  // Both calls must have started before either deferred resolves — proof of overlap, no timing.
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, ['alpha', 'beta']);
  gates[1].resolve();
  gates[0].resolve();
  await pending;

  const types = session.events.map((e) => `${e.type}:${e.data.toolCallId ?? e.data.toolCallId}`);
  assert.deepEqual(types, [
    'tool/call:c1',
    'tool/call:c2',
    'tool/result:c1',
    'tool/result:c2',
  ]);
  const results = session.events.filter((e) => e.type === 'tool/result');
  assert.match(results[0].data.content, /"value":"A"/);
  assert.match(results[1].data.content, /"value":"B"/);
});

test('C1: a tool with executionMode sequential forces the whole batch sequential (pi rule)', async () => {
  const order = [];
  const gate = deferred();
  const tools = createToolRegistry([
    {
      name: 'parallel_reader',
      description: 'r',
      parameters: { type: 'object', properties: {} },
      async execute() {
        order.push('read:start');
        return { ok: true };
      },
    },
    {
      name: 'serial_writer',
      description: 'w',
      parameters: { type: 'object', properties: {} },
      executionMode: 'sequential',
      async execute() {
        order.push('write:start');
        await gate.promise;
        order.push('write:end');
        return { ok: true };
      },
    },
  ]);
  const session = recordingSession();
  const pending = runToolBatch(
    batchArgs({
      session,
      tools,
      toolCalls: [call('c1', 'serial_writer'), call('c2', 'parallel_reader')],
    }),
  );
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['write:start'], 'reader does not start while the sequential writer runs');
  gate.resolve();
  await pending;
  assert.deepEqual(order, ['write:start', 'write:end', 'read:start']);
  assert.deepEqual(
    session.events.map((e) => `${e.type}:${e.data.toolCallId}`),
    ['tool/call:c1', 'tool/result:c1', 'tool/call:c2', 'tool/result:c2'],
  );
});

test('C1: concurrencyKey serializes same-file calls in source order but not different files', async () => {
  const sameFileGate = deferred();
  const started = [];
  let callsOnA = 0;
  const tools = createToolRegistry([
    {
      name: 'writer',
      description: 'w',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      concurrencyKey: (args) => args.path,
      async execute(args) {
        started.push(`start:${args.path}:${args.n}`);
        if (args.path === 'a.txt' && args.n === 1) await sameFileGate.promise;
        started.push(`end:${args.path}:${args.n}`);
        if (args.path === 'a.txt') callsOnA++;
        return { n: args.n };
      },
    },
  ]);
  const session = recordingSession();
  const pending = runToolBatch(
    batchArgs({
      session,
      tools,
      toolCalls: [
        call('c1', 'writer', { path: 'a.txt', n: 1 }),
        call('c2', 'writer', { path: 'a.txt', n: 2 }),
        call('c3', 'writer', { path: 'b.txt', n: 3 }),
      ],
    }),
  );
  await new Promise((r) => setImmediate(r));
  // b.txt runs while a.txt call 1 is still held; second a.txt call waits for the first.
  assert.deepEqual(started, ['start:a.txt:1', 'start:b.txt:3', 'end:b.txt:3']);
  sameFileGate.resolve();
  await pending;
  assert.equal(callsOnA, 2);
  const aOrder = started.filter((s) => s.includes('a.txt'));
  assert.deepEqual(aOrder, ['start:a.txt:1', 'end:a.txt:1', 'start:a.txt:2', 'end:a.txt:2']);
  assert.deepEqual(
    session.events.filter((e) => e.type === 'tool/result').map((e) => e.data.toolCallId),
    ['c1', 'c2', 'c3'],
  );
});

test('C1: toolConcurrency 1 disables parallelism and keeps the original interleaved order', async () => {
  const gates = [deferred(), deferred()];
  const started = [];
  const tools = createToolRegistry([
    {
      name: 'one',
      description: '1',
      parameters: { type: 'object', properties: {} },
      async execute() {
        started.push('one');
        await gates[0].promise;
        return { ok: true };
      },
    },
    {
      name: 'two',
      description: '2',
      parameters: { type: 'object', properties: {} },
      async execute() {
        started.push('two');
        await gates[1].promise;
        return { ok: true };
      },
    },
  ]);
  const session = recordingSession();
  const pending = runToolBatch(
    batchArgs({
      session,
      tools,
      config: { toolConcurrency: 1 },
      toolCalls: [call('c1', 'one'), call('c2', 'two')],
    }),
  );
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, ['one']);
  gates[0].resolve();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, ['one', 'two']);
  gates[1].resolve();
  await pending;
  assert.deepEqual(
    session.events.map((e) => `${e.type}:${e.data.toolCallId}`),
    ['tool/call:c1', 'tool/result:c1', 'tool/call:c2', 'tool/result:c2'],
  );
});

test('C1: rollback flags order mutating batches so each checkpoint can observe the previous edit', async () => {
  const gate = deferred();
  const started = [];
  const tools = createToolRegistry([
    {
      name: 'writer_one',
      description: 'w',
      parameters: { type: 'object', properties: {} },
      tier: 'write',
      mutates: true,
      async execute() {
        started.push('one');
        await gate.promise;
        return { ok: true };
      },
    },
    {
      name: 'writer_two',
      description: 'w',
      parameters: { type: 'object', properties: {} },
      tier: 'write',
      mutates: true,
      async execute() {
        started.push('two');
        return { ok: true };
      },
    },
  ]);
  const session = recordingSession();
  const pending = runToolBatch(
    batchArgs({
      session,
      tools,
      config: { toolConcurrency: 4, rollbackOnVerifyFail: true },
      toolCalls: [call('c1', 'writer_one'), call('c2', 'writer_two')],
    }),
  );
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, ['one'], 'second mutating call waits for the first checkpointed mutation');
  gate.resolve();
  await pending;
  assert.deepEqual(started, ['one', 'two']);
  assert.deepEqual(
    session.events.map((e) => `${e.type}:${e.data.toolCallId}`),
    ['tool/call:c1', 'tool/result:c1', 'tool/call:c2', 'tool/result:c2'],
  );
});

test('C1: same-file writes in one live batch land in source order and the session still validates', async () => {
  const ws = makeTempDir('jjh-concurrency-');
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    sessionPath: join(ws, 's.jsonl'),
    approvalPrompt: async () => 'allow_tool',
    script: [
      {
        kind: 'stream',
        toolCalls: [
          { id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'note.txt', content: 'first\n' }) },
          { id: 'w2', name: 'fs_write', argsRaw: JSON.stringify({ path: 'note.txt', content: 'second\n' }) },
        ],
      },
      { kind: 'stream', text: 'done' },
    ],
  });
  const res = await rt.run({ text: 'write twice' });
  assert.equal(res.ok, true);
  assert.equal(readFileSync(join(ws, 'note.txt'), 'utf8'), 'second\n');
  const results = rt.session.find('tool/result').map((e) => e.data.toolCallId);
  assert.deepEqual(results, ['w1', 'w2']);
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('C1: --tool-concurrency validates its range and JJH_TOOL_CONCURRENCY is honored', () => {
  const ws = makeTempDir('jjh-concurrency-cfg-');
  const base = { workspaceRoot: ws, provider: 'mock', script: [{ kind: 'stream', text: 'ok' }] };
  assert.throws(
    () => createRuntime({ ...base, toolConcurrency: 0 }),
    (err) => err.code === 'CONFIG_INVALID' && /tool-concurrency/.test(err.message),
  );
  assert.throws(
    () => createRuntime({ ...base, toolConcurrency: 2.5 }),
    (err) => err.code === 'CONFIG_INVALID',
  );
  const rt = createRuntime({ ...base, env: { ...process.env, JJH_TOOL_CONCURRENCY: '3' } });
  assert.equal(rt.config.toolConcurrency, 3);
});
