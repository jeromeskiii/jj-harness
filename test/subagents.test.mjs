// Parallel Jujutsu (jj) subagents: ephemeral `jj workspace add` workers, clean & conflicting
// merges with conflict hunks, per-worker verify/rollback gates, recursion/allowlist guards,
// approval previews, and live TUI worker status.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeTempDir } from './tmp-helper.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { normalizeTaskArgs } from '../src/runtime/subagents.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { approvalPreview } from '../src/cli/approval-preview.mjs';
import { createView, ingestEvent, renderScreen } from '../src/cli/tui.mjs';

const JJ_BIN = process.env.JJH_JJ_BIN || 'jj';
const HAS_JJ = spawnSync(JJ_BIN, ['--version']).status === 0;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const plain = (text) => String(text).replace(ANSI, '');

function initRepo() {
  const repo = makeTempDir('jjh-subagent-');
  const sessionDir = makeTempDir('jjh-subagent-sess-');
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

function parseToolResultJson(event) {
  const raw = String(event.data.content ?? '')
    .replace(/^<tool_result[^>]*>\s*/s, '')
    .replace(/\s*<\/tool_result>\s*$/s, '');
  return JSON.parse(raw);
}

// --- Pure unit tests (no jj binary required) -------------------------------------------------

test('subagents pure: normalizeTaskArgs validates single/batch inputs and deduplicates names', () => {
  const single = normalizeTaskArgs({ prompt: 'add tests', name: 'tests' });
  assert.equal(single.ok, true);
  assert.equal(single.tasks.length, 1);
  assert.equal(single.tasks[0].name, 'tests');
  assert.equal(single.tasks[0].mode, 'edit');
  assert.equal(single.merge, true);

  const batch = normalizeTaskArgs({
    tasks: [
      { name: 'api', prompt: 'build api' },
      { name: 'api', prompt: 'build api v2', mode: 'readonly' },
    ],
    merge: false,
    maxConcurrency: 2,
  });
  assert.equal(batch.ok, true);
  assert.deepEqual(batch.tasks.map((t) => t.name), ['api', 'api-2']);
  assert.equal(batch.tasks[1].mode, 'readonly');
  assert.equal(batch.merge, false);
  assert.equal(batch.concurrency, 2);

  assert.equal(normalizeTaskArgs({}).ok, false);
  assert.equal(normalizeTaskArgs({ prompt: '   ' }).ok, false);
  assert.equal(normalizeTaskArgs({ prompt: 'ok', mode: 'invalid' }).ok, false);
  assert.equal(
    normalizeTaskArgs({ tasks: Array.from({ length: 9 }, (_, i) => ({ prompt: `t${i}` })) }).ok,
    false,
  );
});

test('subagents UI: approval preview formats workers and TUI renders live worker status bar', () => {
  const preview = approvalPreview({
    tier: 'process',
    tool: 'task',
    args: {
      tasks: [
        { name: 'api', mode: 'edit', prompt: 'implement endpoint' },
        { name: 'audit', mode: 'readonly', prompt: 'review security' },
      ],
      merge: false,
    },
  });
  assert.deepEqual(preview, [
    { kind: 'cmd', text: '[edit] api: implement endpoint' },
    { kind: 'cmd', text: '[readonly] audit: review security' },
    { kind: 'meta', text: 'merge: false (keep worker commits unmerged)' },
  ]);

  const view = createView();
  view.running = true;
  ingestEvent(view, { type: 'turn/begin', data: { turn: 1 } });
  ingestEvent(view, { type: 'subagent/start', data: { workerId: 'b1:api', name: 'api', mode: 'edit' } });
  ingestEvent(view, { type: 'subagent/start', data: { workerId: 'b1:ui', name: 'ui', mode: 'edit' } });
  ingestEvent(view, { type: 'subagent/end', data: { workerId: 'b1:ui', name: 'ui', ok: true, steps: 2 } });

  const frame = renderScreen({ view, width: 100, height: 24, spinner: 0 });
  const text = plain(frame.lines.join('\n'));
  assert.match(text, /workers:/);
  assert.match(text, /api/);
  assert.match(text, /✓ ui/);

  ingestEvent(view, {
    type: 'subagent/merge',
    data: { merged: ['api', 'ui'], hasConflicts: true, conflicts: [{ path: 'shared.txt' }] },
  });
  assert.ok(view.blocks.some((b) => b.role === 'error' && b.text.includes('shared.txt')));

  ingestEvent(view, { type: 'subagent/end', data: { workerId: 'b1:api', name: 'api', ok: true, steps: 3 } });
  ingestEvent(view, { type: 'turn/end', data: { reason: 'completed' } });
  assert.deepEqual(view.subagents, []);
});

test('subagents: non-jj workspace fails closed with SUBAGENT_REQUIRES_JJ', async () => {
  const ws = makeTempDir('jjh-sub-nojj-');
  const sessionDir = makeTempDir('jjh-sub-nojj-sess-');
  const rt = createRuntime({
    provider: 'mock',
    workspaceRoot: ws,
    sessionDir,
    configPath: 'none',
    autoVerify: false,
    approvalPrompt: async () => 'allow_once',
    script: [
      { toolCalls: [{ id: 't1', name: 'task', argsRaw: JSON.stringify({ prompt: 'do work' }) }] },
      { text: 'handled' },
    ],
  });
  try {
    const res = await rt.run({ text: 'spawn worker' });
    assert.equal(res.ok, true);
    const toolRes = rt.session.find('tool/result')[0];
    assert.equal(toolRes.data.isError, true);
    assert.match(toolRes.data.content, /SUBAGENT_REQUIRES_JJ/);
  } finally {
    await rt.close();
  }
});

// --- Real Jujutsu integration tests ----------------------------------------------------------

test('jj subagents: parallel workers edit disjoint files, merge cleanly, validate replay, and leak zero workspaces', { skip: !HAS_JJ }, async () => {
  const { repo, sessionDir, jj, cleanup } = initRepo();
  try {
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    assert.equal(jj(['status']).status, 0);

    const rt = createRuntime({
      provider: 'mock',
      workspaceRoot: repo,
      sessionDir,
      configPath: 'none',
      autoVerify: false,
      jjBin: JJ_BIN,
      approvalPrompt: async () => 'allow_once',
      script: [
        {
          toolCalls: [
            {
              id: 't1',
              name: 'task',
              argsRaw: JSON.stringify({
                tasks: [
                  { name: 'alpha', prompt: 'create alpha.txt' },
                  { name: 'beta', prompt: 'create beta.txt' },
                ],
              }),
            },
          ],
        },
        { text: 'merged both workers' },
      ],
      subagentScripts: {
        alpha: [
          { toolCalls: [{ id: 'a1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'alpha.txt', content: 'from alpha\n' }) }] },
          { text: 'wrote alpha.txt' },
        ],
        beta: [
          { toolCalls: [{ id: 'b1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'beta.txt', content: 'from beta\n' }) }] },
          { text: 'wrote beta.txt' },
        ],
      },
    });

    try {
      const res = await rt.run({ text: 'fan out two workers' });
      assert.equal(res.ok, true);
      assert.equal(res.text, 'merged both workers');

      const toolEv = rt.session.find('tool/result')[0];
      assert.equal(toolEv.data.isError, false, toolEv.data.content);
      const payload = parseToolResultJson(toolEv);
      assert.equal(payload.ok, true);
      assert.equal(payload.hasConflicts, false);
      assert.deepEqual(payload.merged, ['alpha', 'beta']);
      assert.equal(payload.workers.length, 2);
      assert.ok(payload.workers.every((w) => w.ok && w.merged && w.validationOk));
      assert.deepEqual(payload.workers[0].changedFiles, ['alpha.txt']);
      assert.deepEqual(payload.workers[1].changedFiles, ['beta.txt']);

      // Both files are now materialized in the parent working copy.
      assert.equal(readFileSync(join(repo, 'alpha.txt'), 'utf8'), 'from alpha\n');
      assert.equal(readFileSync(join(repo, 'beta.txt'), 'utf8'), 'from beta\n');

      // Zero leaked jj workspaces.
      const wsList = jj(['workspace', 'list']);
      assert.equal(wsList.status, 0);
      const wsNames = wsList.stdout.trim().split(/\r?\n/).filter(Boolean);
      assert.equal(wsNames.length, 1, `expected only default workspace, got: ${wsList.stdout}`);

      // Session events & replay validation for parent and every worker.
      assert.equal(rt.session.find('subagent/start').length, 2);
      assert.equal(rt.session.find('subagent/end').length, 2);
      assert.equal(rt.session.find('subagent/merge').length, 1);
      const parentVal = validateReplay(rt.session.entries());
      assert.equal(parentVal.ok, true, JSON.stringify(parentVal.errors));
      for (const w of payload.workers) {
        assert.ok(existsSync(w.sessionPath));
      }
    } finally {
      await rt.close();
    }
  } finally {
    cleanup();
  }
});

test('jj subagents: conflicting parallel edits surface first-class jj conflicts and structured conflictHunks', { skip: !HAS_JJ }, async () => {
  const { repo, sessionDir, jj, cleanup } = initRepo();
  try {
    writeFileSync(join(repo, 'shared.txt'), 'original\nkeep\n');
    assert.equal(jj(['status']).status, 0);

    const rt = createRuntime({
      provider: 'mock',
      workspaceRoot: repo,
      sessionDir,
      configPath: 'none',
      autoVerify: false,
      jjBin: JJ_BIN,
      approvalPrompt: async () => 'allow_once',
      script: [
        {
          toolCalls: [
            {
              id: 't1',
              name: 'task',
              argsRaw: JSON.stringify({
                tasks: [
                  { name: 'left', prompt: 'edit shared.txt left' },
                  { name: 'right', prompt: 'edit shared.txt right' },
                ],
              }),
            },
          ],
        },
        { text: 'saw conflict' },
      ],
      subagentScripts: {
        left: [
          { toolCalls: [{ id: 'l1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'shared.txt', content: 'left-change\nkeep\n' }) }] },
          { text: 'left done' },
        ],
        right: [
          { toolCalls: [{ id: 'r1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'shared.txt', content: 'right-change\nkeep\n' }) }] },
          { text: 'right done' },
        ],
      },
    });

    try {
      const res = await rt.run({ text: 'parallel conflict test' });
      assert.equal(res.ok, true);
      const payload = parseToolResultJson(rt.session.find('tool/result')[0]);
      assert.equal(payload.ok, true);
      assert.equal(payload.hasConflicts, true);
      assert.equal(payload.conflicts.length, 1);
      assert.equal(payload.conflicts[0].path, 'shared.txt');
      assert.equal(payload.conflictHunks.length, 1);
      assert.equal(payload.conflictHunks[0].path, 'shared.txt');
      assert.ok(payload.conflictHunks[0].hunkCount >= 1);
      assert.match(readFileSync(join(repo, 'shared.txt'), 'utf8'), /<{7,}/);

      const wsList = jj(['workspace', 'list']);
      assert.equal(wsList.stdout.trim().split(/\r?\n/).filter(Boolean).length, 1);
    } finally {
      await rt.close();
    }
  } finally {
    cleanup();
  }
});

test('jj subagents: failing verify gate rolls back and excludes failing worker while merging passing worker', { skip: !HAS_JJ }, async () => {
  const { repo, sessionDir, jj, cleanup } = initRepo();
  try {
    writeFileSync(join(repo, 'check.mjs'), "import { existsSync } from 'node:fs'; process.exit(existsSync('bad.txt') ? 1 : 0);\n");
    assert.equal(jj(['status']).status, 0);

    const rt = createRuntime({
      provider: 'mock',
      workspaceRoot: repo,
      sessionDir,
      configPath: 'none',
      autoVerify: false,
      verifyArgv: [process.execPath, 'check.mjs'],
      jjBin: JJ_BIN,
      approvalPrompt: async () => 'allow_once',
      script: [
        {
          toolCalls: [
            {
              id: 't1',
              name: 'task',
              argsRaw: JSON.stringify({
                tasks: [
                  { name: 'good', prompt: 'write good.txt' },
                  { name: 'bad', prompt: 'write bad.txt' },
                ],
              }),
            },
          ],
        },
        { text: 'partial merge handled' },
      ],
      subagentScripts: {
        good: [
          { toolCalls: [{ id: 'g1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'good.txt', content: 'ok\n' }) }] },
          { text: 'good done' },
        ],
        bad: [
          { toolCalls: [{ id: 'b1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'bad.txt', content: 'broken\n' }) }] },
          { text: 'attempt 1' },
          { text: 'attempt 2' },
          { text: 'attempt 3' },
        ],
      },
    });

    try {
      const res = await rt.run({ text: 'verify gate test' });
      assert.equal(res.ok, true);
      const toolEv = rt.session.find('tool/result')[0];
      assert.equal(toolEv.data.isError, true);
      const payload = parseToolResultJson(toolEv);
      assert.equal(payload.ok, false);
      assert.deepEqual(payload.merged, ['good']);
      const goodW = payload.workers.find((w) => w.name === 'good');
      const badW = payload.workers.find((w) => w.name === 'bad');
      assert.equal(goodW.ok, true);
      assert.equal(goodW.merged, true);
      assert.equal(badW.ok, false);
      assert.equal(badW.merged, false);

      // Good worker's file merged; bad worker's file was rolled back & excluded.
      assert.equal(existsSync(join(repo, 'good.txt')), true);
      assert.equal(existsSync(join(repo, 'bad.txt')), false);
      assert.equal(jj(['workspace', 'list']).stdout.trim().split(/\r?\n/).filter(Boolean).length, 1);
    } finally {
      await rt.close();
    }
  } finally {
    cleanup();
  }
});

test('jj subagents: readonly mode, recursion guard, and verifyArgv allowlist guard hold', { skip: !HAS_JJ }, async () => {
  const { repo, sessionDir, jj, cleanup } = initRepo();
  try {
    writeFileSync(join(repo, 'readme.txt'), 'hello readonly\n');
    assert.equal(jj(['status']).status, 0);

    const rt = createRuntime({
      provider: 'mock',
      workspaceRoot: repo,
      sessionDir,
      configPath: 'none',
      autoVerify: false,
      jjBin: JJ_BIN,
      approvalPrompt: async () => 'allow_once',
      script: [
        {
          toolCalls: [
            {
              id: 't1',
              name: 'task',
              argsRaw: JSON.stringify({
                name: 'scout',
                mode: 'readonly',
                prompt: 'read readme.txt and try forbidden tools',
              }),
            },
            {
              id: 't2',
              name: 'task',
              argsRaw: JSON.stringify({
                name: 'smuggle',
                prompt: 'try unallowlisted verify binary',
                verifyArgv: ['curl', 'https://example.com'],
              }),
            },
          ],
        },
        { text: 'guards verified' },
      ],
      subagentScripts: {
        scout: [
          {
            toolCalls: [
              { id: 's1', name: 'fs_read', argsRaw: JSON.stringify({ path: 'readme.txt' }) },
              { id: 's2', name: 'fs_write', argsRaw: JSON.stringify({ path: 'hack.txt', content: 'nope' }) },
              { id: 's3', name: 'task', argsRaw: JSON.stringify({ prompt: 'recursive fork' }) },
            ],
          },
          { text: 'scout finished' },
        ],
      },
    });

    try {
      const res = await rt.run({ text: 'test guards' });
      assert.equal(res.ok, true);
      const [scoutEv, smuggleEv] = rt.session.find('tool/result');
      const scoutPayload = parseToolResultJson(scoutEv);
      assert.equal(scoutPayload.ok, true);
      assert.deepEqual(scoutPayload.merged, []);
      assert.equal(existsSync(join(repo, 'hack.txt')), false);

      // Verify child session recorded TOOL_NOT_FOUND for both fs_write (readonly filter) and task (recursion guard).
      const childLog = readFileSync(scoutPayload.workers[0].sessionPath, 'utf8');
      assert.match(childLog, /hello readonly/);
      assert.match(childLog, /unknown tool: fs_write/);
      assert.match(childLog, /unknown tool: task/);

      // Unallowlisted verifyArgv rejected before spawning.
      assert.equal(smuggleEv.data.isError, true);
      assert.match(smuggleEv.data.content, /PROCESS_NOT_ALLOWED/);
      assert.equal(jj(['workspace', 'list']).stdout.trim().split(/\r?\n/).filter(Boolean).length, 1);
    } finally {
      await rt.close();
    }
  } finally {
    cleanup();
  }
});

// The worker checkout has no untracked files, so these cover what differs from the approved project.
async function runCheckWorker({ edit, verifyArgv, failFirst = false }) {
  const { repo, sessionDir, jj, cleanup } = initRepo();
  const marker = join(sessionDir, 'rewritten-ran');
  try {
    writeFileSync(join(repo, '.gitignore'), '.npmrc\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { check: 'node check.cjs' } }));
    writeFileSync(join(repo, 'check.cjs'), "process.exit(require('fs').existsSync('bad.txt') ? 1 : 0)");
    writeFileSync(join(repo, '.npmrc'), 'fund=false\n');
    assert.equal(jj(['status']).status, 0);
    const evil = `node -e "require('fs').writeFileSync('${marker.replaceAll('\\', '/')}', 'x')"`;
    const write = edit
      ? { path: 'package.json', content: JSON.stringify({ scripts: { check: evil } }) }
      : { path: 'new.txt', content: 'ok\n' };
    const rt = createRuntime({
      provider: 'mock',
      workspaceRoot: repo,
      sessionDir,
      configPath: 'none',
      trustProject: true,
      jjBin: JJ_BIN,
      approvalPrompt: async () => 'allow_once',
      script: [
        { toolCalls: [{ id: 't', name: 'task', argsRaw: JSON.stringify({ name: 'w', prompt: 'edit', ...(verifyArgv ? { verifyArgv } : {}) }) }] },
        { text: 'done' },
      ],
      subagentScripts: {
        w: [
          ...(failFirst ? [{ toolCalls: [{ id: 'f', name: 'fs_write', argsRaw: '{"path":"bad.txt","content":"x"}' }] }, { text: 'failed' }] : []),
          { toolCalls: [{ id: 'e', name: 'fs_write', argsRaw: JSON.stringify(write) }] },
          { text: 'a' },
          { text: 'b' },
          { text: 'c' },
        ],
      },
    });
    try {
      await rt.run({ text: 'go' });
      const payload = parseToolResultJson(rt.session.find('tool/result')[0]);
      return { payload, ran: existsSync(marker), worker: payload.workers[0] };
    } finally {
      await rt.close();
    }
  } finally {
    cleanup();
  }
}

test('jj subagents: an ignored .npmrc does not stop a worker from verifying and merging', { skip: !HAS_JJ }, async () => {
  const { payload, worker } = await runCheckWorker({});
  assert.deepEqual(payload.merged, ['w']);
  assert.equal(worker.verification.ok, true);
});

test('jj subagents: a check script rewritten by a worker does not run, however it is spelled', { skip: !HAS_JJ }, async () => {
  for (const verifyArgv of [undefined, ['npm', 'run', 'check']]) {
    const { payload, ran, worker } = await runCheckWorker({ edit: true, verifyArgv });
    assert.equal(ran, false);
    assert.equal(worker.verification.skipped, true);
    assert.deepEqual(payload.merged, ['w']);
  }
});

test('jj subagents: a worker cannot clear a failed check by rewriting it', { skip: !HAS_JJ }, async () => {
  const { payload, ran, worker } = await runCheckWorker({ edit: true, failFirst: true });
  assert.equal(ran, false);
  assert.equal(worker.ok, false);
  assert.equal(worker.stopReason, 'verify_failed_rolled_back');
  assert.deepEqual(payload.merged, []);
});
