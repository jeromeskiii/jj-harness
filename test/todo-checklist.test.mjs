import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { makeTempDir } from './tmp-helper.mjs';

import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { MAX_TODO_ITEMS, formatTodoLines, formatTodoSummary, latestTodos, normalizeTodos, summarizeTodos } from '../src/session/todos.mjs';
import {
  SLASH_COMMANDS,
  completionFor,
  createView,
  ingestEvent,
  parseKeys,
  renderScreen,
  renderTodoLines,
  runTui,
} from '../src/cli/tui.mjs';
import { main } from '../src/cli/main.mjs';

const stripAnsi = (s) => String(s ?? '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

function makeTtyPair({ columns = 100, rows = 28 } = {}) {
  const stdin = new EventEmitter();
  stdin.isTTY = true;
  stdin.rawMode = false;
  stdin.setRawMode = (flag) => {
    stdin.rawMode = Boolean(flag);
  };
  stdin.resume = () => {};
  stdin.pause = () => {};
  stdin.setEncoding = () => {};

  const chunks = [];
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = columns;
  stdout.rows = rows;
  stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  return {
    stdin,
    stdout,
    chunks,
    output: () => chunks.join(''),
    send: (text) => stdin.emit('data', text),
  };
}

function makeChatIo(lines) {
  const out = [];
  const err = [];
  const stdin = Readable.from(lines.map((line) => `${line}\n`));
  stdin.isTTY = false;
  return {
    stdin,
    stdout: { isTTY: false, write: (s) => { out.push(String(s)); return true; } },
    stderr: { isTTY: false, write: (s) => { err.push(String(s)); return true; } },
    out: () => out.join(''),
    err: () => err.join(''),
  };
}

test('normalizeTodos validates, auto-assigns non-colliding IDs, collapses whitespace, and rejects invalid input', () => {
  const { todos, counts } = normalizeTodos([
    { id: '2', content: '  Ship\n\tchecklist  ', status: 'in_progress' },
    { content: 'Write tests', status: 'pending' },
    { content: 'Update docs', status: 'completed' },
  ]);
  assert.deepEqual(todos, [
    { id: '2', content: 'Ship checklist', status: 'in_progress' },
    { id: '1', content: 'Write tests', status: 'pending' },
    { id: '3', content: 'Update docs', status: 'completed' },
  ]);
  assert.deepEqual(counts, { total: 3, pending: 1, inProgress: 1, completed: 1, cancelled: 0 });
  assert.equal(formatTodoSummary(counts), 'todos: 1/3 done · 1 active');
  assert.deepEqual(formatTodoLines(todos), ['▸ Ship checklist', '☐ Write tests', '✓ Update docs']);

  assert.throws(() => normalizeTodos([{ content: '   ', status: 'pending' }]), /must not be empty/);
  assert.throws(
    () => normalizeTodos([
      { id: 'dup', content: 'a', status: 'pending' },
      { id: 'dup', content: 'b', status: 'pending' },
    ]),
    /duplicate todo id/,
  );
  assert.throws(() => normalizeTodos([{ content: 'a', status: 'bogus' }]), /status must be one of/);
  const tooMany = Array.from({ length: MAX_TODO_ITEMS + 1 }, (_, i) => ({ content: `item ${i}`, status: 'pending' }));
  assert.throws(() => normalizeTodos(tooMany), /at most/);

  const cleared = normalizeTodos([]);
  assert.deepEqual(cleared.todos, []);
  assert.equal(formatTodoSummary(cleared.counts), 'cleared todos');
});

test('todo_write runs at readonly tier, persists todo/update events, skips mutations/verify, and validates replay', async () => {
  const ws = makeTempDir('jjh-todo-rt-');
  let approvalPrompts = 0;
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    sessionPath: join(ws, 's.jsonl'),
    permissionMode: 'plan',
    verifyArgv: ['node', '-e', 'process.exit(1)'],
    approvalPrompt: async () => {
      approvalPrompts += 1;
      return 'deny';
    },
    script: [
      {
        kind: 'stream',
        toolCalls: [
          {
            id: 't1',
            name: 'todo_write',
            argsRaw: JSON.stringify({
              todos: [
                { content: 'Inspect repo', status: 'completed' },
                { content: 'Implement feature', status: 'in_progress' },
                { content: 'Run tests', status: 'pending' },
              ],
            }),
          },
        ],
      },
      { kind: 'stream', text: 'Plan recorded.' },
    ],
  });

  const res = await rt.run({ text: 'Plan the feature' });
  assert.equal(res.ok, true);
  assert.equal(res.stopReason, 'completed');
  assert.equal(approvalPrompts, 0, 'todo_write must auto-approve without prompting');
  assert.equal(rt.session.find('worktree/mutation').length, 0, 'todo_write must not count as a worktree mutation');
  assert.equal(rt.session.find('verify/result').length, 0, 'todo_write must not trigger post-edit verification');

  const updates = rt.session.find('todo/update');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].data.todos.length, 3);
  assert.deepEqual(updates[0].data.counts, { total: 3, pending: 1, inProgress: 1, completed: 1, cancelled: 0 });

  const toolRes = rt.session.find('tool/result')[0].data;
  assert.equal(toolRes.isError, false);
  assert.equal(toolRes.ui.summary, 'todos: 1/3 done · 1 active');

  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('todo checklist survives --resume (unsealed) and --fork-session (sealed continuation)', async () => {
  const ws = makeTempDir('jjh-todo-cont-');
  const parentPath = join(ws, 'parent.jsonl');
  const parent = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    sessionPath: parentPath,
    script: [
      {
        kind: 'stream',
        toolCalls: [
          {
            id: 't1',
            name: 'todo_write',
            argsRaw: JSON.stringify({
              todos: [
                { id: 'step-1', content: 'Scaffold tool', status: 'completed' },
                { id: 'step-2', content: 'Wire TUI', status: 'in_progress' },
              ],
            }),
          },
        ],
      },
      { kind: 'stream', text: 'Halfway there.' },
    ],
  });
  const parentRes = await parent.run({ text: 'Start work', seal: false });
  assert.equal(parentRes.ok, true);

  // Resume unsealed session directly.
  const resumed = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    resumePath: parentPath,
    script: [{ kind: 'stream', text: 'Continuing.' }],
  });
  assert.equal(latestTodos(resumed.session.events).length, 2);
  await resumed.run({ text: 'Continue', seal: true });
  assert.equal(validateReplay(resumed.session.entries()).ok, true);

  // Fork sealed session (simulating jjh -c / --fork-session).
  const forkedPath = join(ws, 'forked.jsonl');
  const forked = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    forkFromPath: parentPath,
    sessionPath: forkedPath,
    script: [{ kind: 'stream', text: 'Picked up checklist.' }],
  });
  const inherited = latestTodos(forked.session.events);
  assert.deepEqual(inherited, [
    { id: 'step-1', content: 'Scaffold tool', status: 'completed' },
    { id: 'step-2', content: 'Wire TUI', status: 'in_progress' },
  ]);
  const inheritedEvent = forked.session.lastOfType('todo/update');
  assert.equal(inheritedEvent.data.inheritedFrom, parent.session.header.sessionId);

  const forkRes = await forked.run({ text: 'Finish up', seal: true });
  assert.equal(forkRes.ok, true);
  assert.equal(validateReplay(forked.session.entries()).ok, true);
});

test('TUI reducer and renderScreen render checklist panel, collapse on popups/tight height, window large lists, and sanitize', () => {
  const view = createView();
  ingestEvent(view, { type: 'user/input', data: { text: 'Build checklist' } });
  ingestEvent(view, {
    type: 'todo/update',
    data: {
      todos: [
        { id: '1', content: 'Add tool', status: 'completed' },
        { id: '2', content: 'Render \x1b[31mTUI\x1b[0m panel', status: 'in_progress' },
        { id: '3', content: 'Write tests', status: 'pending' },
        { id: '4', content: 'Dropped idea', status: 'cancelled' },
      ],
    },
  });
  // Checklist persists across subsequent turn boundaries.
  ingestEvent(view, { type: 'turn/begin', data: { turn: 2 } });
  ingestEvent(view, { type: 'turn/end', data: { turn: 2, reason: 'completed' } });
  assert.equal(view.todos.length, 4);

  const expanded = renderScreen({ view, width: 90, height: 26 });
  const plain = expanded.lines.map(stripAnsi).join('\n');
  assert.match(plain, /☑ plan\s+1\/4 done\s+·\s+1 active\s+\[Ctrl\+T\]/);
  assert.match(plain, /✓ Add tool/);
  assert.match(plain, /▸ Render TUI panel/);
  assert.match(plain, /☐ Write tests/);
  assert.match(plain, /⊘ Dropped idea/);
  assert.ok(!expanded.lines.some((l) => l.includes('\x1b[31mTUI')), 'escape sequence inside todo content must be stripped');

  // Explicit collapse shows 1-line summary.
  view.todosCollapsed = true;
  const collapsed = renderScreen({ view, width: 90, height: 26 });
  const collapsedPlain = collapsed.lines.map(stripAnsi).join('\n');
  assert.match(collapsedPlain, /☑ plan 1\/4 · ▸ Render TUI panel/);
  assert.ok(!collapsedPlain.includes('☐ Write tests'));
  view.todosCollapsed = false;

  // Opening an approval panel auto-collapses checklist to 1 summary line so the diff has room.
  const withApproval = renderScreen({
    view,
    width: 90,
    height: 24,
    approval: { tier: 'write', tool: 'fs_write', path: 'a.txt', args: { path: 'a.txt', content: 'hi' } },
  });
  const approvalPlain = withApproval.lines.map(stripAnsi).join('\n');
  assert.match(approvalPlain, /approve write a\.txt/);
  assert.match(approvalPlain, /☑ plan 1\/4 · ▸ Render TUI panel/);
  assert.ok(!approvalPlain.includes('☐ Write tests'));

  // Tight terminal height (H=6) collapses safely without colliding with header, transcript, composer, or status bar.
  const tiny = renderScreen({ view, width: 80, height: 6 });
  assert.equal(tiny.lines.length, 6);
  assert.match(stripAnsi(tiny.lines[0]), /jjh /);
  assert.match(stripAnsi(tiny.lines[3]), /☑ plan 1\/4/);
  assert.match(stripAnsi(tiny.lines[4]), /❯ /);
  assert.match(stripAnsi(tiny.lines[5]), /ready/);

  // Windowing for >6 todos keeps the in_progress item visible and notes +N more.
  const many = Array.from({ length: 10 }, (_, i) => ({
    id: String(i + 1),
    content: `Task ${i + 1}`,
    status: i < 6 ? 'completed' : i === 6 ? 'in_progress' : 'pending',
  }));
  const windowed = renderTodoLines(many, 90, { maxRows: 7 }).map(stripAnsi);
  assert.equal(windowed.length, 7);
  assert.match(windowed[0], /\+4 more/);
  assert.ok(windowed.some((l) => l.includes('▸ Task 7')), 'active item must stay visible in window');
  assert.ok(windowed.some((l) => l.includes('✓ Task 6')), 'preceding item provides context');

  // Ctrl+T key parsing and /todos slash completion.
  assert.deepEqual(parseKeys('\x14'), [{ key: 'toggle-todos' }]);
  assert.ok(SLASH_COMMANDS.some((c) => c.name === '/todos'));
  const comp = completionFor('/tod', 4);
  assert.equal(comp?.items[0]?.label, '/todos');
});

test('interactive runTui renders live todo_write updates, toggles via Ctrl+T, and supports /todos & /todos clear', async () => {
  const ws = makeTempDir('jjh-todo-tui-');
  const tty = makeTtyPair({ columns: 96, rows: 26 });
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    sessionPath: join(ws, 'tui.jsonl'),
    script: [
      {
        kind: 'stream',
        toolCalls: [
          {
            id: 'c1',
            name: 'todo_write',
            argsRaw: JSON.stringify({
              todos: [
                { content: 'Audit code', status: 'completed' },
                { content: 'Ship checklist', status: 'in_progress' },
              ],
            }),
          },
        ],
      },
      { kind: 'stream', text: 'Checklist updated.' },
    ],
  });

  const done = runTui({
    options: { workspaceRoot: ws, provider: 'mock', model: 'mock', initialPrompt: 'Plan work' },
    io: { stdin: tty.stdin, stdout: tty.stdout, process: new EventEmitter() },
    runtime: rt,
  });

  const waitUntil = async (pred, timeoutMs = 2000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error('timed out waiting for TUI state');
  };

  await waitUntil(() => stripAnsi(tty.output()).includes('Checklist updated.'));
  assert.match(stripAnsi(tty.output()), /☑ plan\s+1\/2 done\s+·\s+1 active/);
  assert.match(stripAnsi(tty.output()), /Ship checklist/);

  // Toggle collapse with Ctrl+T.
  tty.chunks.length = 0;
  tty.send('\x14');
  await waitUntil(() => stripAnsi(tty.output()).includes('☑ plan 1/2 · ▸ Ship checklist'));

  // /todos prints full checklist to transcript and expands.
  tty.chunks.length = 0;
  tty.send('/todos\r');
  await waitUntil(() => stripAnsi(tty.output()).includes('todos: 1/2 done · 1 active'));

  // /todos clear appends a clearing todo/update event.
  tty.chunks.length = 0;
  tty.send('/todos clear\r');
  await waitUntil(() => stripAnsi(tty.output()).includes('todos cleared'));
  assert.deepEqual(latestTodos(rt.session.events), []);

  tty.send('/exit\r');
  const code = await done;
  assert.equal(code, 0);
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('jjh chat supports /todos and /todos clear in both text and --json modes', async () => {
  const ws = makeTempDir('jjh-todo-chat-');
  const scriptPath = join(ws, 'script.json');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(
    scriptPath,
    JSON.stringify([
      {
        kind: 'stream',
        toolCalls: [
          {
            id: 'c1',
            name: 'todo_write',
            argsRaw: JSON.stringify({
              todos: [{ content: 'Check build', status: 'in_progress' }],
            }),
          },
        ],
      },
      { kind: 'stream', text: 'On it.' },
    ]),
  );

  // Text mode
  const ioText = makeChatIo(['/todos', 'Go', '/todos', '/todos clear', '/todos', '/exit']);
  const exitText = await main(
    ['chat', '--provider', 'mock', '--workspace', ws, '--script', scriptPath, '--session', join(ws, 'chat-text.jsonl')],
    ioText,
  );
  assert.equal(exitText, 0);
  const textOut = ioText.out();
  assert.match(textOut, /todos: empty/);
  assert.match(textOut, /todos: 0\/1 done · 1 active/);
  assert.match(textOut, /▸ Check build/);
  assert.match(textOut, /todos cleared/);

  // JSON mode
  const ioJson = makeChatIo(['Go', '/todos', '/todos clear', '/exit']);
  const exitJson = await main(
    ['chat', '--provider', 'mock', '--workspace', ws, '--script', scriptPath, '--session', join(ws, 'chat-json.jsonl'), '--json'],
    ioJson,
  );
  assert.equal(exitJson, 0);
  const records = ioJson
    .out()
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const todoSnapshots = records.filter((r) => r.type === 'todos');
  assert.equal(todoSnapshots.length, 2);
  assert.equal(todoSnapshots[0].todos.length, 1);
  assert.deepEqual(todoSnapshots[0].counts, summarizeTodos([{ content: 'Check build', status: 'in_progress' }]));
  assert.deepEqual(todoSnapshots[1].todos, []);
});
