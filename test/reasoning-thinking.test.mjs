import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAiCompatibleAdapter } from '../src/llm/adapters/openai.mjs';
import { AnthropicMessagesAdapter } from '../src/llm/adapters/anthropic.mjs';
import { collectStream } from '../src/loop/collect.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { applyDelta, createView, ingestEvent, parseKeys, renderBody, runTui } from '../src/cli/tui.mjs';

function makeSseFetch(events) {
  const payload = events.map((e) => (typeof e === 'string' ? e : `data: ${JSON.stringify(e)}\n\n`)).join('');
  const encoder = new TextEncoder();
  return async () => ({
    ok: true,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    }),
  });
}

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return dir;
}

class FakeInput extends EventEmitter {
  setRawMode() {}
  resume() {}
  pause() {}
  setEncoding() {}
  send(s) {
    this.emit('data', s);
  }
}

class FakeOutput extends EventEmitter {
  constructor(columns = 100, rows = 24) {
    super();
    this.columns = columns;
    this.rows = rows;
    this.chunks = [];
  }
  write(chunk) {
    this.chunks.push(String(chunk));
    return true;
  }
  text() {
    return this.chunks.join('');
  }
  stripAnsi() {
    return this.text().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  }
}

async function waitFor(fn, label, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

test('OpenAiCompatibleAdapter emits thinking_delta for reasoning_content and reasoning', async () => {
  const adapter = new OpenAiCompatibleAdapter({
    apiKey: 'test-key',
    model: 'deepseek-r1',
    fetchImpl: makeSseFetch([
      { choices: [{ delta: { reasoning_content: '' } }] },
      { choices: [{ delta: { reasoning_content: 'Step 1. ' } }] },
      { choices: [{ delta: { reasoning: 'Step 2.' } }] },
      { choices: [{ delta: { content: 'Answer.' } }] },
      {
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
      'data: [DONE]\n\n',
    ]),
  });

  const collected = await collectStream(adapter, { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(collected.thinking, 'Step 1. Step 2.');
  assert.equal(collected.text, 'Answer.');
  assert.deepEqual(
    collected.deltas.filter((d) => d.type === 'thinking_delta'),
    [
      { type: 'thinking_delta', text: 'Step 1. ' },
      { type: 'thinking_delta', text: 'Step 2.' },
    ],
  );
});

test('AnthropicMessagesAdapter emits thinking_delta while preserving assistant thinking blocks', async () => {
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":8,"output_tokens":0}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Check invariants"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Done."}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ];
  const adapter = new AnthropicMessagesAdapter({
    apiKey: 'test-key',
    model: 'claude-sonnet-4-5',
    fetchImpl: makeSseFetch(sse),
  });

  const collected = await collectStream(adapter, { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(collected.thinking, 'Check invariants');
  assert.equal(collected.text, 'Done.');
  assert.equal(collected.assistantBlocks?.[0]?.type, 'thinking');
  assert.equal(collected.assistantBlocks?.[0]?.thinking, 'Check invariants');
});

test('runtime logs assistant.thinking only when present and keeps replay valid', async () => {
  const ws = makeTempDir('jjh-thinking-log-');
  try {
    const rt = createRuntime({
      provider: 'mock',
      workspaceRoot: ws,
      sessionPath: join(ws, 's.jsonl'),
      script: [
        { kind: 'stream', thinking: 'Plan first', text: 'First answer' },
        { kind: 'stream', text: 'Plain answer' },
      ],
    });
    const r1 = await rt.run({ text: 'one', seal: false });
    const r2 = await rt.run({ text: 'two', seal: true });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);

    const streamEvents = rt.session.events.filter((e) => e.type === 'llm/stream');
    assert.equal(streamEvents.length, 2);
    assert.equal(streamEvents[0].data.assistant.thinking, 'Plan first');
    assert.equal('thinking' in streamEvents[1].data.assistant, false);
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('TUI reducer and renderBody handle live/settled thinking blocks and retry resets', () => {
  assert.deepEqual(parseKeys('\x12'), [{ key: 'toggle-thinking' }]);

  const view = createView();
  view.running = true;
  applyDelta(view, { type: 'thinking_delta', text: 'line one\n' });
  applyDelta(view, { type: 'thinking_delta', text: 'line two' });
  applyDelta(view, { type: 'text_delta', text: 'visible answer' });

  const collapsedLive = renderBody(view, 80).join('\n');
  assert.match(collapsedLive, /thinking… \(2 lines · 17 chars\).*\[Ctrl\+R\]/);
  assert.doesNotMatch(collapsedLive, /line one/);
  assert.match(collapsedLive, /visible answer/);

  view.thinkingExpanded = true;
  const expandedLive = renderBody(view, 80).join('\n');
  assert.match(expandedLive, /│ line one/);
  assert.match(expandedLive, /│ line two/);

  // Retry clears stale draftThinking.
  ingestEvent(view, { type: 'llm/retry', data: { attempt: 1, delayMs: 200 } });
  assert.equal(view.draftThinking, '');

  // Settled OpenAI-style assistant.thinking and Anthropic-style providerContent thinking.
  view.running = false;
  view.thinkingExpanded = false;
  ingestEvent(view, {
    type: 'llm/stream',
    data: { assistant: { thinking: 'secret step', text: 'ok' } },
  });
  ingestEvent(view, {
    type: 'llm/stream',
    data: {
      assistant: {
        providerContent: [{ type: 'thinking', thinking: 'anthropic thought' }],
        text: 'done',
      },
    },
  });

  const collapsedSettled = renderBody(view, 80).join('\n');
  assert.match(collapsedSettled, /▸ thought \(1 line · 11 chars\)/);
  assert.doesNotMatch(collapsedSettled, /secret step/);
  assert.doesNotMatch(collapsedSettled, /anthropic thought/);

  view.thinkingExpanded = true;
  const expandedSettled = renderBody(view, 80).join('\n');
  assert.match(expandedSettled, /│ secret step/);
  assert.match(expandedSettled, /│ anthropic thought/);
});

test('interactive runTui toggles reasoning blocks with Ctrl+R and /thinking', async () => {
  const ws = makeTempDir('jjh-thinking-tui-');
  try {
    const input = new FakeInput();
    const output = new FakeOutput(90, 20);
    const running = runTui({
      options: {
        provider: 'mock',
        workspaceRoot: ws,
        sessionPath: join(ws, 'tui.jsonl'),
        initialPrompt: 'explain',
        script: [{ kind: 'stream', thinking: 'HIDDEN_REASONING_TOKEN', text: 'Final reply' }],
      },
      io: { stdin: input, stdout: output, process: new EventEmitter() },
    });

    await waitFor(() => output.stripAnsi().includes('Final reply'), 'final reply');
    assert.match(output.stripAnsi(), /▸ thought \(1 line · 22 chars\)/);
    assert.doesNotMatch(output.stripAnsi(), /HIDDEN_REASONING_TOKEN/);

    // Ctrl+R expands.
    input.send('\x12');
    await waitFor(() => output.stripAnsi().includes('HIDDEN_REASONING_TOKEN'), 'expanded reasoning via Ctrl+R');

    // /thinking off collapses again.
    input.send('/thinking off\r');
    await waitFor(() => output.stripAnsi().includes('thinking collapsed'), '/thinking off');

    // /thinking on expands again.
    input.send('/thinking on\r');
    await waitFor(() => output.stripAnsi().includes('thinking expanded'), '/thinking on');

    input.send('/exit\r');
    assert.equal(await running, 0);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
