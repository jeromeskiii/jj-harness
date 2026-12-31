import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createRuntime } from '../src/runtime/wire.mjs';
import { mutationEventsFromJjSession, mutationFromJjSession } from '../design/adapter-jj.mjs';
import { makeTempDir } from './tmp-helper.mjs';

test('loop: fs_write emits MutationEvent the subsystem can consume', async () => {
  const ws = makeTempDir('jjh-mut-');
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [
      {
        kind: 'stream',
        toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: './card.css', content: '.card { padding: 16px; }\n' }) }],
      },
      { kind: 'stream', text: 'wrote card.css' },
    ],
    sessionPath: join(ws, 's.jsonl'),
    approvalPrompt: async () => 'allow_tool',
  });
  const res = await rt.run({ text: 'write card.css' });
  assert.equal(res.ok, true);

  const emitted = rt.session.find('mutation');
  assert.equal(emitted.length, 1);
  const event = emitted[0].data;
  assert.equal(event.harness, 'jj-harness');
  assert.equal(event.taskId, `${rt.session.header.sessionId}:1`);
  assert.deepEqual(event.routes, []);
  assert.equal(event.files[0].path, 'card.css');
  assert.equal(typeof event.files[0].sha256, 'string');
  assert.equal(event.rev, event.files[0].sha256);
  assert.equal('status' in event, false);
  assert.equal(rt.session.find('worktree/mutation').length, 1);

  const consumed = mutationFromJjSession({
    sessionId: rt.session.header.sessionId,
    events: rt.session.events,
  });
  assert.deepEqual(consumed, event);
  assert.deepEqual(mutationEventsFromJjSession(rt.session.events), [event]);

  const log = readFileSync(join(ws, 's.jsonl'), 'utf8');
  assert.match(log, /"type":"mutation"/);
  assert.doesNotMatch(log, /DesignReport/);
});

test('loop: denied write does not emit MutationEvent', async () => {
  const ws = makeTempDir('jjh-mut-deny-');
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [
      {
        kind: 'stream',
        toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'nope.txt', content: 'x' }) }],
      },
      { kind: 'stream', text: 'denied' },
    ],
    sessionPath: join(ws, 's.jsonl'),
    approvalPrompt: async () => 'deny',
  });
  await rt.run({ text: 'try write' });
  assert.equal(rt.session.find('mutation').length, 0);
});
