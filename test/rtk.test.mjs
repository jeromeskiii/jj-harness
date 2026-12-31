import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { shellJoin, shellSplit, createRtkRewriter } from '../src/runtime/rtk.mjs';
import { LocalProcess, ProcessError } from '../src/runtime/process-local.mjs';
import { Config } from '../src/runtime/config.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';

function makeTempDir(prefix = 'jjh-rtk-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeRtk(dir) {
  const bin = join(dir, 'rtk');
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "rewrite" ]; then
  shift
  [ "$1" = "--" ] && shift
  case "$1" in
    "git status"*) echo "rtk $1"; exit 0 ;;
    "jj log"*) echo "rtk $1"; exit 3 ;;
    "node "*) exit 1 ;;
    *) exit 2 ;;
  esac
fi
printf 'RTK:%s\\n' "$*"
`,
  );
  chmodSync(bin, 0o755);
  return realpathSync(bin);
}

test('RTK: shellJoin/shellSplit round-trip and reject shell operators', () => {
  const argv = ['git', 'commit', '-m', "it's a test"];
  assert.deepEqual(shellSplit(shellJoin(argv)), argv);
  assert.equal(shellSplit('git status | head'), null);
  assert.equal(shellSplit('git status && echo ok'), null);
  assert.equal(shellSplit('git "unterminated'), null);
});

test('RTK: createRtkRewriter uses rtk rewrite exit codes and fails open', async () => {
  const dir = makeTempDir();
  try {
    const fake = makeFakeRtk(dir);
    const rw = createRtkRewriter({ mode: 'on', bin: fake, pathEnv: dir });
    assert.ok(rw);
    const hit0 = await rw.rewrite(['git', 'status', '--short'], { cwd: dir, env: process.env });
    assert.deepEqual(hit0.argv, [fake, 'git', 'status', '--short']);
    const hit3 = await rw.rewrite(['jj', 'log', '-n', '5'], { cwd: dir, env: process.env });
    assert.deepEqual(hit3.argv, [fake, 'jj', 'log', '-n', '5']);
    assert.equal(await rw.rewrite(['node', '-v'], { cwd: dir, env: process.env }), null);
    assert.equal(createRtkRewriter({ mode: 'off', bin: fake, pathEnv: dir }), null);
    assert.equal(createRtkRewriter({ mode: 'auto', bin: 'missing-rtk-bin', pathEnv: dir }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RTK: LocalProcess rewrites after allowlist check and audits requestedArgv', async () => {
  const ws = makeTempDir();
  try {
    const fake = makeFakeRtk(ws);
    const rewriter = createRtkRewriter({ mode: 'on', bin: fake, pathEnv: ws });
    const audited = [];
    const proc = new LocalProcess({
      root: ws,
      allowlist: ['git', 'node'],
      audit: (e) => audited.push(e),
      env: { PATH: `${ws}:${process.env.PATH ?? '/usr/bin:/bin'}` },
      rewriter,
    });
    const res = await proc.exec({ argv: ['git', 'status', '--short'] });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.trim(), 'RTK:git status --short');
    assert.deepEqual(res.argv, [fake, 'git', 'status', '--short']);
    assert.deepEqual(res.requestedArgv, ['git', 'status', '--short']);
    assert.deepEqual(audited[0].data.argv, [fake, 'git', 'status', '--short']);
    assert.deepEqual(audited[0].data.requestedArgv, ['git', 'status', '--short']);

    await assert.rejects(() => proc.exec({ argv: ['curl', 'https://example.com'] }), (e) => e instanceof ProcessError && e.code === 'PROCESS_NOT_ALLOWED');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('RTK: runtime wires process_exec through rtk end-to-end and replays cleanly', async () => {
  const ws = makeTempDir();
  try {
    const fake = makeFakeRtk(ws);
    const rt = createRuntime({
      workspaceRoot: ws,
      provider: 'mock',
      rtk: 'on',
      rtkBin: fake,
      sessionPath: join(ws, 'rtk.jsonl'),
      approvalPrompt: async () => 'allow_once',
      script: [
        { kind: 'stream', toolCalls: [{ id: 'p1', name: 'process_exec', argsRaw: JSON.stringify({ argv: ['git', 'status'] }) }] },
        { kind: 'stream', text: 'done' },
      ],
    });
    const res = await rt.run({ text: 'status' });
    assert.equal(res.ok, true);
    const execEvent = rt.session.find('process/exec')[0].data;
    assert.deepEqual(execEvent.argv, [fake, 'git', 'status']);
    assert.deepEqual(execEvent.requestedArgv, ['git', 'status']);
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('RTK: Config parses JJH_RTK / JJH_RTK_BIN / JJH_RTK_TIMEOUT_MS', () => {
  const ws = makeTempDir();
  try {
    const cfg = Config.load({ workspaceRoot: ws, env: { JJH_RTK: 'off', JJH_RTK_BIN: '/opt/rtk', JJH_RTK_TIMEOUT_MS: '1500' } });
    assert.equal(cfg.rtk, 'off');
    assert.equal(cfg.rtkBin, '/opt/rtk');
    assert.equal(cfg.rtkTimeoutMs, 1500);
    assert.throws(() => Config.load({ workspaceRoot: ws, env: { JJH_RTK: 'bogus' } }), /JJH_RTK/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('RTK: real rtk binary rewrites git status (skipped when unavailable)', async (t) => {
  const ws = makeTempDir();
  try {
    const bin = Config.load({ workspaceRoot: ws }).rtkBin;
    if (spawnSync(bin, ['--version'], { encoding: 'utf8' }).status !== 0) {
      t.skip(`rtk binary not available (${bin})`);
      return;
    }
    const rw = createRtkRewriter({ mode: 'on', bin, pathEnv: process.env.PATH ?? '/usr/bin:/bin' });
    assert.ok(rw);
    const res = await rw.rewrite(['git', 'status'], { cwd: ws, env: process.env });
    assert.ok(res);
    assert.equal(res.argv[0], rw.binPath);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
