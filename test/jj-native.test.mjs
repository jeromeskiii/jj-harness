// jj-native loop: per-mutation checkpoints, last-mutation undo, mutation-scoped rollback, conflict surfacing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { pendingCheckpoints } from '../src/session/jj-checkpoints.mjs';
import { parseConflictList, parseConflictedRevisions } from '../src/tools/jj.mjs';

const JJ_BIN = process.env.JJH_JJ_BIN || 'jj';
const HAS_JJ = spawnSync(JJ_BIN, ['--version']).status === 0;

function initRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'jjh-native-'));
  const sessionDir = mkdtempSync(join(tmpdir(), 'jjh-native-sess-'));
  const jj = (args) => spawnSync(JJ_BIN, ['--no-pager', '--color=never', ...args], { cwd: repo, encoding: 'utf8' });
  assert.equal(jj(['git', 'init']).status, 0);
  assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
  assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
  const cleanup = () => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  };
  return { repo, sessionDir, jj, cleanup };
}

const write = (id, path, content) => ({ id, name: 'fs_write', argsRaw: JSON.stringify({ path, content }) });
const resultText = (rt, i) => rt.session.find('tool/result')[i].data.content;

test('checkpoint stack: dedupes no-op mutations, pops on restore/rollback, clears on verified', () => {
  const ev = (type, data, seq) => ({ type, data, seq });
  const base = [
    ev('jj/checkpoint', { opId: 'a', toolCallId: 'c1', tool: 'fs_write' }, 1),
    ev('jj/checkpoint', { opId: 'a', toolCallId: 'c2', tool: 'fs_write' }, 2),
    ev('jj/checkpoint', { opId: 'b', toolCallId: 'c3', tool: 'fs_edit' }, 3),
    ev('jj/checkpoint', { opId: 'c', toolCallId: 'c4', tool: 'process_exec' }, 4),
  ];
  assert.deepEqual(pendingCheckpoints(base).map((c) => c.opId), ['a', 'b', 'c']);
  assert.deepEqual(
    pendingCheckpoints([...base, ev('jj/checkpoint_restored', { opId: 'c' }, 5)]).map((c) => c.opId),
    ['a', 'b'],
  );
  assert.deepEqual(
    pendingCheckpoints([...base, ev('jj/rollback', { opId: 'b', ok: true }, 5)]).map((c) => c.opId),
    ['a'],
  );
  assert.equal(pendingCheckpoints([...base, ev('jj/rollback', { opId: 'b', ok: false }, 5)]).length, 3);
  assert.deepEqual(pendingCheckpoints([...base, ev('verify/result', { ok: true }, 5)]), []);
  assert.equal(pendingCheckpoints([...base, ev('verify/result', { ok: false }, 5)]).length, 3);
});

test('jj output parsers: conflict list and conflicted revisions', () => {
  assert.deepEqual(parseConflictList('c.txt    2-sided conflict\nsub dir/f.txt    3-sided conflict\n'), [
    { path: 'c.txt', description: '2-sided conflict' },
    { path: 'sub dir/f.txt', description: '3-sided conflict' },
  ]);
  assert.deepEqual(parseConflictList(''), []);
  assert.deepEqual(parseConflictedRevisions('twwtstszrquv\ttrue\tright side\nabc\tfalse\tchild\n'), [
    { changeId: 'twwtstszrquv', workingCopy: true, description: 'right side' },
    { changeId: 'abc', workingCopy: false, description: 'child' },
  ]);
});

test('per-mutation checkpoints: jj_undo with no args undoes only the last mutation', { skip: !HAS_JJ }, async () => {
  const { repo, sessionDir, cleanup } = initRepo();
  try {
    writeFileSync(join(repo, 'seed.txt'), 'seed\n');
    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj'],
      provider: 'mock',
      jjSnapshot: true,
      script: [
        { kind: 'stream', toolCalls: [write('w1', 'a.txt', 'first\n')] },
        { kind: 'stream', toolCalls: [write('w2', 'b.txt', 'second\n')] },
        { kind: 'stream', toolCalls: [{ id: 'u1', name: 'jj_undo', argsRaw: '{}' }] },
        { kind: 'stream', text: 'undid the second edit' },
      ],
      sessionPath: join(sessionDir, 'session.jsonl'),
      approvalPrompt: async (req) => (req.tier === 'write' ? 'allow_tool' : 'allow_once'),
    });
    const res = await rt.run({ text: 'two edits, undo one' });
    assert.equal(res.ok, true);

    const checkpoints = rt.session.find('jj/checkpoint');
    assert.deepEqual(checkpoints.map((e) => e.data.toolCallId), ['w1', 'w2'], 'one checkpoint per mutation; jj_undo adds none');
    assert.equal(checkpoints[0].data.baseline, true);
    assert.equal(rt.session.find('jj/snapshot').length, 1, 'one whole-turn baseline');

    assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'first\n', 'earlier edit survives');
    assert.equal(existsSync(join(repo, 'b.txt')), false, 'last mutation undone');
    assert.match(resultText(rt, 2), /"target":"last_mutation"/);
    assert.match(resultText(rt, 2), /"undone":\{"tool":"fs_write","toolCallId":"w2"\}/);
    assert.deepEqual(pendingCheckpoints(rt.session.events).map((c) => c.toolCallId), ['w1']);
    assert.equal(rt.session.find('jj/checkpoint_restored').length, 1);
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    cleanup();
  }
});

test('jj_undo target=last_mutation without any checkpoint fails clearly instead of running jj undo', { skip: !HAS_JJ }, async () => {
  const { repo, sessionDir, cleanup } = initRepo();
  try {
    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj'],
      provider: 'mock',
      script: [
        { kind: 'stream', toolCalls: [{ id: 'u1', name: 'jj_undo', argsRaw: JSON.stringify({ target: 'last_mutation' }) }] },
        { kind: 'stream', text: 'nothing to undo' },
      ],
      sessionPath: join(sessionDir, 'session.jsonl'),
      approvalPrompt: async () => 'allow_once',
    });
    await rt.run({ text: 'undo' });
    const result = rt.session.find('tool/result')[0].data;
    assert.equal(result.isError, true);
    assert.match(result.content, /no recorded mutation checkpoint/);
  } finally {
    cleanup();
  }
});

test('rollbackScope=mutation: walks back newest-first and keeps edits that verify', { skip: !HAS_JJ }, async () => {
  const { repo, sessionDir, jj, cleanup } = initRepo();
  try {
    writeFileSync(join(repo, 'app.txt'), 'good\n');
    assert.equal(jj(['commit', '-m', 'seed']).status, 0);
    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj', 'node'],
      provider: 'mock',
      script: [
        {
          kind: 'stream',
          toolCalls: [
            write('w1', 'notes.txt', 'keep me\n'),
            write('w2', 'app.txt', 'bad\n'),
            write('w3', 'extra.txt', 'collateral\n'),
          ],
        },
        { kind: 'stream', text: 'first attempt done' },
        { kind: 'stream', text: 'giving up without fix' },
      ],
      sessionPath: join(sessionDir, 'session.jsonl'),
      verifyArgv: [process.execPath, '-e', "process.exit(require('fs').readFileSync('app.txt','utf8').includes('bad') ? 1 : 0)"],
      maxContinuations: 1,
      rollbackOnVerifyFail: true,
      rollbackScope: 'mutation',
      approvalPrompt: async () => 'allow_tool',
    });
    const res = await rt.run({ text: 'edit, break app, verify' });
    assert.equal(res.stopReason, 'verify_failed_rolled_back');

    const rollbacks = rt.session.find('jj/rollback').map((e) => e.data);
    assert.deepEqual(rollbacks.map((r) => [r.scope, r.ok]), [['mutation', true], ['mutation', true]]);
    const probes = rt.session.find('verify/result').filter((e) => e.data.phase === 'rollback_probe');
    assert.deepEqual(probes.map((e) => e.data.ok), [false, true], 'verified after undoing w3, still failing until w2 is undone');

    assert.equal(readFileSync(join(repo, 'notes.txt'), 'utf8'), 'keep me\n', 'good edit before the bad one is kept');
    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'good\n', 'bad edit undone');
    assert.equal(existsSync(join(repo, 'extra.txt')), false, 'edits after the bad one are undone too');
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    cleanup();
  }
});

test('rollbackScope=mutation falls through to the turn baseline when no intermediate state verifies', { skip: !HAS_JJ }, async () => {
  const { repo, sessionDir, jj, cleanup } = initRepo();
  try {
    writeFileSync(join(repo, 'app.txt'), 'good\n');
    assert.equal(jj(['commit', '-m', 'seed']).status, 0);
    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj', 'node'],
      provider: 'mock',
      script: [
        { kind: 'stream', toolCalls: [write('w1', 'app.txt', 'bad\n'), write('w2', 'extra.txt', 'x\n')] },
        { kind: 'stream', text: 'first attempt done' },
        { kind: 'stream', text: 'giving up' },
      ],
      sessionPath: join(sessionDir, 'session.jsonl'),
      verifyArgv: [process.execPath, '-e', 'process.exit(1)'],
      maxContinuations: 1,
      rollbackOnVerifyFail: true,
      rollbackScope: 'mutation',
      approvalPrompt: async () => 'allow_tool',
    });
    const res = await rt.run({ text: 'always failing verify' });
    assert.equal(res.stopReason, 'verify_failed_rolled_back');
    assert.equal(rt.session.find('jj/rollback').length, 2);
    assert.equal(rt.session.find('jj/rollback').at(-1).data.opId, rt.session.find('jj/snapshot')[0].data.opId);
    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'good\n');
    assert.equal(existsSync(join(repo, 'extra.txt')), false);
  } finally {
    cleanup();
  }
});

test('jj_status surfaces conflicts as structured fields, and reports a clean tree as hasConflicts:false', { skip: !HAS_JJ }, async () => {
  const { repo, sessionDir, jj, cleanup } = initRepo();
  try {
    const runStatus = async (name) => {
      const rt = createRuntime({
        workspaceRoot: repo,
        jjBin: JJ_BIN,
        execAllowlist: ['jj'],
        provider: 'mock',
        script: [
          { kind: 'stream', toolCalls: [{ id: 's1', name: 'jj_status', argsRaw: '{}' }] },
          { kind: 'stream', text: 'ok' },
        ],
        sessionPath: join(sessionDir, `${name}.jsonl`),
      });
      await rt.run({ text: 'status' });
      return resultText(rt, 0);
    };

    writeFileSync(join(repo, 'c.txt'), 'A\n');
    assert.equal(jj(['commit', '-m', 'base']).status, 0);
    assert.match(await runStatus('clean'), /"hasConflicts":false/);

    writeFileSync(join(repo, 'c.txt'), 'L\n');
    assert.equal(jj(['commit', '-m', 'left']).status, 0);
    assert.equal(jj(['new', '-m', 'right', 'description(exact:"base\\n")']).status, 0);
    writeFileSync(join(repo, 'c.txt'), 'R\n');
    assert.equal(jj(['rebase', '-r', '@', '-d', 'description(exact:"left\\n")']).status, 0);

    const conflicted = await runStatus('conflicted');
    assert.match(conflicted, /"hasConflicts":true/);
    assert.match(conflicted, /"conflicts":\[\{"description":"2-sided conflict","path":"c\.txt"\}\]/);
    assert.match(conflicted, /"conflictedRevisions":\[\{"changeId":"[a-z]+","description":"right"\}\]/);
  } finally {
    cleanup();
  }
});
