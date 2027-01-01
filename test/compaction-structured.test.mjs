// C2: structured iterative compaction prompts, tool-result truncation, cumulative file tracking.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './tmp-helper.mjs';
import { join } from 'node:path';
import { SessionLog } from '../src/session/log.mjs';
import { deriveMessages, validateReplay } from '../src/session/derive.mjs';
import { hashValue } from '../src/session/canonical.mjs';
import { CompactionSubsystem } from '../src/runtime/compaction.mjs';
import {
  CREATE_SUMMARY_INSTRUCTIONS,
  SUMMARY_SYSTEM_PROMPT,
  TOOL_RESULT_MAX_CHARS,
  buildSummaryRequest,
  computeFileLists,
  collectFileOps,
  formatFileOperations,
  serializeMessages,
} from '../src/runtime/compaction-format.mjs';
import { OpenAiCompatibleAdapter } from '../src/llm/adapters/openai.mjs';
import { AnthropicMessagesAdapter } from '../src/llm/adapters/anthropic.mjs';

function newLog(ws) {
  return SessionLog.create({
    path: join(ws, 'session.jsonl'),
    workspaceRoot: ws,
    model: 'mock',
    toolsHash: 'tools',
    sessionId: 'c2-session',
    now: () => new Date('2026-12-31T00:00:00.000Z'),
  });
}

function callTurn(log, { user, calls = [], results = [], answer }) {
  log.append('user/input', { text: user });
  if (calls.length > 0 || answer === undefined) {
    log.append('llm/stream', {
      assistant: { text: '', toolCalls: calls.map((c) => ({ id: c.id, name: c.name, argsRaw: JSON.stringify(c.args) })) },
    });
    for (const c of calls) {
      log.append('tool/call', { toolCallId: c.id, name: c.name, argsRaw: JSON.stringify(c.args) });
    }
    for (const r of results) {
      log.append('tool/result', { toolCallId: r.id, name: r.name, content: r.content, isError: Boolean(r.isError) });
    }
  }
  if (answer !== undefined) log.append('llm/stream', { assistant: { text: answer } });
}

test('C2: transcript serialization is plain text, omits thinking, renders calls, truncates tool results', () => {
  const big = 'x'.repeat(TOOL_RESULT_MAX_CHARS + 50);
  const { text, truncatedToolResults } = serializeMessages([
    { role: 'user', content: 'do the thing', attachments: [{ name: 'shot.png', mime: 'image/png', bytes: 12 }] },
    {
      role: 'assistant',
      content: 'reading',
      thinking: 'SECRET THOUGHT',
      toolCalls: [{ id: 'c1', name: 'fs_read', argsRaw: '{"path":"a.txt"}' }],
    },
    { role: 'tool', toolCallId: 'c1', name: 'fs_read', content: big, isError: false },
    { role: 'tool', toolCallId: 'c2', name: 'process_exec', content: 'boom', isError: true },
  ]);
  assert.match(text, /\[User\]: do the thing/);
  assert.match(text, /\[User attachment\]: \[image attachment: shot.png image\/png 12 bytes\]/);
  assert.match(text, /\[Assistant\]: reading/);
  assert.match(text, /\[Assistant tool calls\]: fs_read\(path="a\.txt"\)/);
  assert.match(text, /\[Tool result \(fs_read\)\]: x+\n\n\[\.\.\. 50 more characters truncated\]/);
  assert.match(text, /\[Tool result \(process_exec, error\)\]: boom/);
  assert.ok(!text.includes('SECRET THOUGHT'), 'thinking is omitted from the transcript');
  assert.equal(truncatedToolResults, 1);
  assert.ok(!text.trimStart().startsWith('{'), 'serialized transcript is not raw JSON');
});

test('C2: create vs update summary prompts carry the structured checkpoint format', () => {
  const messages = [{ role: 'user', content: 'ship it' }];
  const create = buildSummaryRequest({ messages });
  assert.equal(create.kind, 'create');
  assert.equal(create.system, SUMMARY_SYSTEM_PROMPT);
  assert.ok(create.prompt.includes(CREATE_SUMMARY_INSTRUCTIONS));
  assert.ok(create.prompt.includes('## Goal') && create.prompt.includes('## Next Steps'));
  assert.ok(!create.prompt.includes('<previous-summary>'));

  const update = buildSummaryRequest({ messages, previousSummary: '## Goal\nprevious goal' });
  assert.equal(update.kind, 'update');
  assert.match(update.prompt, /<previous-summary>\n## Goal\nprevious goal\n<\/previous-summary>/);
  assert.match(update.prompt, /PRESERVE all existing information/);
  assert.equal(
    buildSummaryRequest({ messages, previousSummary: '## Goal\nprevious goal' }).prompt,
    update.prompt,
    'prompt is deterministic',
  );
});

test('C2: compaction sends the structured prompt, truncates tool results, and records file operations', async () => {
  const ws = makeTempDir('jjh-compact-c2-');
  const log = newLog(ws);
  log.append('system', { text: 'sys', templateVersion: log.header.promptTemplateVersion });
  const big = 'A'.repeat(TOOL_RESULT_MAX_CHARS + 500);
  callTurn(log, {
    user: 'read a and write b',
    calls: [
      { id: 'r1', name: 'fs_read', args: { path: 'a.txt' } },
      { id: 'w1', name: 'fs_write', args: { path: 'b.txt', content: 'hi' } },
    ],
    results: [
      { id: 'r1', name: 'fs_read', content: big },
      { id: 'w1', name: 'fs_write', content: '{"ok":true}' },
    ],
    answer: 'done with first turn',
  });
  callTurn(log, { user: 'recent turn', answer: 'recent answer' });

  const requests = [];
  const llm = {
    summarize: async (request) => {
      requests.push(request);
      return '## Goal\nship the feature';
    },
  };
  const sub = new CompactionSubsystem({ config: { contextWindow: 1, compactionMargin: 0, recentTurns: 1 }, session: log, llm });
  const messages = deriveMessages(log.entries());
  const res = await sub.compact({ messages, turn: 2, step: 1, atTurnBoundary: true });
  assert.equal(res.compacted, true);
  assert.equal(requests.length, 1);
  const req = requests[0];
  assert.equal(req.summaryFormat, 'create');
  assert.equal(req.system, SUMMARY_SYSTEM_PROMPT);
  assert.match(req.prompt, /# Conversation/);
  assert.match(req.prompt, /## Progress/);
  assert.ok(req.prompt.includes('[... 500 more characters truncated]'));
  assert.ok(!req.prompt.includes(JSON.stringify(messages)), 'raw JSON transcript is no longer sent');
  assert.equal(req.requestHash, hashValue({ kind: 'summarize', version: 2, prompt: req.prompt }));

  const event = log.lastOfType('compaction');
  assert.equal(event.data.summaryFormat, 'create');
  assert.equal(event.data.toolResultsTruncated, 1);
  assert.deepEqual(event.data.readFiles, ['a.txt']);
  assert.deepEqual(event.data.modifiedFiles, ['b.txt']);
  const summaryMessage = res.postMessages.find((m) => m.role === 'user' && m.content.startsWith('<compaction_summary>'));
  assert.match(summaryMessage.content, /## Goal\nship the feature/);
  assert.match(summaryMessage.content, /<read-files>\na\.txt\n<\/read-files>/);
  assert.match(summaryMessage.content, /<modified-files>\nb\.txt\n<\/modified-files>/);
  assert.equal(validateReplay(log.entries()).ok, true);
});

test('C2: a second compaction updates the previous summary and keeps cumulative file lists', async () => {
  const ws = makeTempDir('jjh-compact-c2b-');
  const log = newLog(ws);
  log.append('system', { text: 'sys', templateVersion: log.header.promptTemplateVersion });
  callTurn(log, {
    user: 'turn one',
    calls: [{ id: 'r1', name: 'fs_read', args: { path: 'a.txt' } }],
    results: [{ id: 'r1', name: 'fs_read', content: 'alpha' }],
    answer: 'one done',
  });
  callTurn(log, {
    user: 'turn two',
    calls: [{ id: 'w1', name: 'fs_write', args: { path: 'b.txt', content: 'beta' } }],
    results: [{ id: 'w1', name: 'fs_write', content: '{"ok":true}' }],
    answer: 'two done',
  });
  const requests = [];
  const llm = {
    summarize: async (request) => {
      requests.push(request);
      return `summary-${requests.length}`;
    },
  };
  const config = { contextWindow: 1, compactionMargin: 0, recentTurns: 1 };
  const sub = new CompactionSubsystem({ config, session: log, llm });
  await sub.compact({ messages: deriveMessages(log.entries()), turn: 2, step: 1, atTurnBoundary: true });

  callTurn(log, { user: 'turn three', answer: 'three done' });
  // Messages after the first compaction start with the summary event; write one more file op.
  log.append('user/input', { text: 'turn four' });
  log.append('llm/stream', {
    assistant: { text: '', toolCalls: [{ id: 'e1', name: 'fs_edit', argsRaw: JSON.stringify({ path: 'c.txt' }) }] },
  });
  log.append('tool/call', {
    toolCallId: 'e1',
    name: 'fs_edit',
    argsRaw: JSON.stringify({ path: 'c.txt' }),
  });
  log.append('tool/result', { toolCallId: 'e1', name: 'fs_edit', content: '{"ok":true}', isError: false });
  log.append('llm/stream', { assistant: { text: 'four done' } });
  log.append('user/input', { text: 'latest turn' });
  log.append('llm/stream', { assistant: { text: 'latest answer' } });

  const second = await new CompactionSubsystem({ config, session: log, llm }).compact({
    messages: deriveMessages(log.entries()),
    turn: 4,
    step: 1,
    atTurnBoundary: true,
  });
  assert.equal(second.compacted, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].summaryFormat, 'update');
  assert.match(requests[1].prompt, /<previous-summary>\nsummary-1\n<\/previous-summary>/);
  const event = log.lastOfType('compaction');
  assert.equal(event.data.summaryFormat, 'update');
  assert.deepEqual(event.data.readFiles, ['a.txt'], 'file ops from already-compacted history stay listed');
  assert.deepEqual(event.data.modifiedFiles, ['b.txt', 'c.txt']);
  assert.equal(validateReplay(log.entries()).ok, true);
});

test('C2: without a model summarizer the local fallback still records format and file lists', async () => {
  const ws = makeTempDir('jjh-compact-c2c-');
  const log = newLog(ws);
  log.append('system', { text: 'sys', templateVersion: log.header.promptTemplateVersion });
  callTurn(log, {
    user: 'old',
    calls: [{ id: 'r1', name: 'fs_read', args: { path: 'a.txt' } }],
    results: [{ id: 'r1', name: 'fs_read', content: 'alpha' }],
    answer: 'old answer',
  });
  callTurn(log, { user: 'new', answer: 'new answer' });
  const sub = new CompactionSubsystem({ config: { contextWindow: 1, compactionMargin: 0, recentTurns: 1 }, session: log, llm: {} });
  const res = await sub.compact({ messages: deriveMessages(log.entries()), turn: 2, step: 1, atTurnBoundary: true });
  assert.equal(res.compacted, true);
  const event = log.lastOfType('compaction');
  assert.equal(event.data.summaryFormat, 'create');
  assert.match(event.data.summary, /\[local summary\]/);
  assert.deepEqual(event.data.readFiles, ['a.txt']);
  assert.match(res.postMessages.find((m) => m.content.startsWith('<compaction_summary>')).content, /<read-files>/);
  assert.equal(validateReplay(log.entries()).ok, true);
});

test('C2: file op helpers treat read-after-write as modified and stay deterministic', () => {
  const ops = collectFileOps({
    events: [
      { type: 'tool/call', data: { name: 'fs_read', argsRaw: '{"path":"z.txt"}' } },
      { type: 'tool/call', data: { name: 'fs_write', argsRaw: '{"path":"m.txt"}' } },
      { type: 'tool/call', data: { name: 'fs_read', argsRaw: '{"path":"m.txt"}' } },
      { type: 'tool/call', data: { name: 'fs_edit', argsRaw: 'not json' } },
      { type: 'tool/call', data: { name: 'process_exec', argsRaw: '{"argv":["node"]}' } },
    ],
  });
  assert.deepEqual(computeFileLists(ops), { readFiles: ['z.txt'], modifiedFiles: ['m.txt'] });
  assert.equal(formatFileOperations([], []), '');
  assert.equal(
    formatFileOperations(['z.txt'], ['m.txt']),
    '\n\n<read-files>\nz.txt\n</read-files>\n\n<modified-files>\nm.txt\n</modified-files>',
  );
});

test('C2: both live adapters use the structured summarize prompt and fall back to the legacy one', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url: String(url), body });
    if (String(url).includes('anthropic')) {
      return { ok: true, json: async () => ({ content: [{ type: 'text', text: 'anthropic-summary' }] }) };
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'openai-summary' } }] }) };
  };
  const openai = new OpenAiCompatibleAdapter({ baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'm', fetchImpl });
  const anthropic = new AnthropicMessagesAdapter({ baseUrl: 'https://api.anthropic.com', apiKey: 'k', model: 'm', fetchImpl });
  const custom = { prompt: 'CUSTOM PROMPT', system: 'CUSTOM SYSTEM', messages: [{ role: 'user', content: 'x' }] };
  assert.equal(await openai.summarize(custom), 'openai-summary');
  assert.equal(await anthropic.summarize(custom), 'anthropic-summary');
  const openaiBody = seen[0].body;
  assert.equal(openaiBody.messages.at(-1).content, 'CUSTOM PROMPT');
  assert.equal(openaiBody.messages[0].content, 'CUSTOM SYSTEM');
  const anthropicBody = seen[1].body;
  assert.equal(anthropicBody.system, 'CUSTOM SYSTEM');
  assert.equal(anthropicBody.messages.at(-1).content[0].text, 'CUSTOM PROMPT');

  await openai.summarize({ messages: [{ role: 'user', content: 'legacy' }] });
  const legacy = seen[2].body;
  assert.match(legacy.messages.at(-1).content, /Summarize the following conversation/);
  assert.equal(legacy.messages[0].content, 'You summarize agent session histories into a compact running summary.');
});
