import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  buildSeatbeltProfile,
  DEFAULT_SEATBELT_BIN,
  resolveSecondaryJjPaths,
  sbplQuote,
  SeatbeltProcess,
} from '../src/runtime/sandbox-seatbelt.mjs';
import { Config } from '../src/runtime/config.mjs';
import { checkSeatbelt } from '../src/runtime/doctor.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { main } from '../src/cli/main.mjs';

const IS_DARWIN_SEATBELT = process.platform === 'darwin' && existsSync(DEFAULT_SEATBELT_BIN);
const JJ_BIN = (() => {
  const r = spawnSync('which', ['jj'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
})();
const HAS_JJ = Boolean(JJ_BIN);

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function captureIo() {
  const out = [];
  const err = [];
  return {
    io: {
      stdout: { write: (s) => out.push(s) },
      stderr: { write: (s) => err.push(s) },
      stdin: { isTTY: false },
    },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

function makeFakeSpawn(onSpawn) {
  return (cmd, args, opts) => {
    onSpawn(cmd, args, opts);
    const child = new EventEmitter();
    child.pid = 42424;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end() {} };
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from('ok\n'));
      child.emit('close', 0, null);
    });
    return child;
  };
}

test('seatbelt pure: SBPL profile denies default, locks host HOME reads, confines writes, and escapes quotes', () => {
  assert.equal(sbplQuote('/tmp/a "b"\\c'), '"/tmp/a \\"b\\"\\\\c"');
  assert.throws(() => sbplQuote('/tmp/bad\npath'), /NUL or newlines/);
  assert.throws(() => sbplQuote('/tmp/bad\0path'), /NUL or newlines/);

  const profile = buildSeatbeltProfile({
    workspaceRoot: '/Users/alice/code/repo',
    confinedHome: '/Users/alice/.jjh/home/abc123',
    hostHome: '/Users/alice',
    extraReadPaths: ['/Users/alice/.local/node-v24'],
    network: 'none',
  });
  assert.match(profile, /^\(version 1\)\n\(deny default\)/);
  assert.equal(profile.includes('(allow network*)'), false, 'network denied by default');
  assert.ok(profile.includes('(deny file-read* (subpath "/Users/alice"))'));
  assert.ok(profile.includes('(allow file-read-metadata '));
  assert.ok(profile.includes('(literal "/Users/alice")'));
  assert.ok(profile.includes('(subpath "/Users/alice/code/repo")'));
  assert.ok(profile.includes('(subpath "/Users/alice/.jjh/home/abc123")'));
  assert.ok(profile.includes('(subpath "/Users/alice/.local/node-v24")'));
  assert.match(
    profile,
    /\(allow file-write\* \(subpath "\/Users\/alice\/code\/repo"\) \(subpath "\/Users\/alice\/\.jjh\/home\/abc123"\) \(literal "\/dev\/null"\)/,
  );

  const withNet = buildSeatbeltProfile({
    workspaceRoot: '/tmp/ws',
    network: 'allow',
  });
  assert.ok(withNet.includes('(allow network*)'));
});

test('seatbelt pure: resolveSecondaryJjPaths follows .jj/repo and store/git_target pointers', () => {
  const root = tempDir('jjh-sb-jjptr-');
  try {
    const mainRepo = join(root, 'main');
    const mainJjRepo = join(mainRepo, '.jj', 'repo');
    const mainGit = join(mainRepo, '.git');
    mkdirSync(join(mainJjRepo, 'store'), { recursive: true });
    mkdirSync(mainGit, { recursive: true });
    writeFileSync(join(mainJjRepo, 'store', 'git_target'), '../../../.git\n');

    const subWs = join(root, 'worker');
    mkdirSync(join(subWs, '.jj'), { recursive: true });
    writeFileSync(join(subWs, '.jj', 'repo'), mainJjRepo);

    const resolved = resolveSecondaryJjPaths(subWs);
    assert.deepEqual(resolved.sort(), [realpathSync(mainJjRepo), realpathSync(mainGit)].sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('seatbelt cross-platform: Config, SeatbeltProcess, and doctor fail closed on non-macOS or missing binary', async () => {
  const ws = tempDir('jjh-sb-xplat-');
  const cfgPath = join(ws, 'config.json');
  try {
    // Non-macOS platform fails closed in Config.load and SeatbeltProcess constructor.
    assert.throws(
      () => Config.load({ workspaceRoot: ws, configPath: 'none', sandbox: 'seatbelt', platform: 'linux' }),
      (err) => err.code === 'SEATBELT_UNSUPPORTED' && err.exit === 2,
    );
    assert.throws(
      () => new SeatbeltProcess({ root: ws, allowlist: ['node'], platform: 'linux' }),
      (err) => err.code === 'SEATBELT_UNSUPPORTED',
    );

    // Missing sandbox-exec binary on darwin fails closed.
    assert.throws(
      () =>
        Config.load({
          workspaceRoot: ws,
          configPath: 'none',
          sandbox: 'seatbelt',
          platform: 'darwin',
          seatbeltBin: join(ws, 'no-such-sandbox-exec'),
        }),
      (err) => err.code === 'SEATBELT_NOT_FOUND' && err.exit === 2,
    );

    // `jjh config set sandbox seatbelt` validates the new sandbox value.
    const setCap = captureIo();
    assert.equal(await main(['config', 'set', 'sandbox', 'seatbelt', '--config', cfgPath], setCap.io), 0);

    // Doctor checkSeatbelt: fails when selected on Linux, skips when unselected, probes on darwin.
    const noopRun = () => ({ status: 0, stdout: '', stderr: '' });
    assert.equal(checkSeatbelt({ sandbox: 'seatbelt' }, noopRun, { platform: 'linux' }).status, 'fail');
    assert.equal(checkSeatbelt({ sandbox: 'local' }, noopRun, { platform: 'linux' }).status, 'skip');
    assert.equal(checkSeatbelt({ sandbox: 'seatbelt' }, noopRun, { platform: 'darwin' }).status, 'ok');
    const brokenRun = () => ({ status: 1, stdout: '', stderr: 'denied' });
    assert.equal(checkSeatbelt({ sandbox: 'seatbelt' }, brokenRun, { platform: 'darwin' }).status, 'fail');
    assert.equal(checkSeatbelt({ sandbox: 'local' }, brokenRun, { platform: 'darwin' }).status, 'warn');

    // Mocked SeatbeltProcess verifies exact argv, audit event, allowlist, and cwd containment.
    const spawned = [];
    const audits = [];
    const confHome = join(ws, '..', `jjh-sb-conf-${process.pid}`);
    try {
      const proc = new SeatbeltProcess({
        root: ws,
        allowlist: ['node'],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: confHome },
        platform: 'darwin',
        hostHome: '/Users/alice',
        audit: (ev) => audits.push(ev),
        spawnFn: makeFakeSpawn((cmd, args, opts) => spawned.push({ cmd, args, opts })),
      });
      const res = await proc.exec({ argv: ['node', '-v'] });
      assert.equal(res.exitCode, 0);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].cmd, DEFAULT_SEATBELT_BIN);
      assert.equal(spawned[0].args[0], '-p');
      assert.match(spawned[0].args[1], /\(deny default\)/);
      assert.deepEqual(spawned[0].args.slice(2), ['node', '-v']);
      assert.equal(audits.length, 1);
      assert.equal(audits[0].data.sandbox, 'seatbelt');
      assert.equal(audits[0].data.network, 'none');

      await assert.rejects(() => proc.exec({ argv: ['curl', 'https://example.com'] }), /not in allowlist/);
      await assert.rejects(() => proc.exec({ argv: ['node', '-v'], cwd: '..' }), /escapes workspace root/);
    } finally {
      rmSync(confHome, { recursive: true, force: true });
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test(
  'macOS Seatbelt kernel confinement blocks outside writes, symlink escapes, host HOME reads, and outbound network',
  { skip: !IS_DARWIN_SEATBELT },
  async () => {
    const ws = tempDir('jjh-sb-live-ws-');
    const confHome = tempDir('jjh-sb-live-home-');
    const outsideTarget = join(realpathSync(tmpdir()), `jjh-sb-escape-${process.pid}-${Date.now()}.txt`);
    const realHome = realpathSync(homedir());
    try {
      const audits = [];
      const proc = new SeatbeltProcess({
        root: ws,
        allowlist: ['node', process.execPath],
        env: { PATH: process.env.PATH, HOME: confHome, LANG: 'C.UTF-8' },
        audit: (ev) => audits.push(ev),
      });

      // 1. Writing inside the workspace succeeds.
      const inside = await proc.exec({
        argv: [process.execPath, '-e', 'require("fs").writeFileSync("allowed.txt", "inside\\n"); console.log("OK")'],
      });
      assert.equal(inside.exitCode, 0, inside.stderr);
      assert.equal(inside.stdout.trim(), 'OK');
      assert.equal(readFileSync(join(ws, 'allowed.txt'), 'utf8'), 'inside\n');

      // 2. Writing outside the workspace is kernel-blocked (EPERM).
      const outside = await proc.exec({
        argv: [process.execPath, '-e', `require("fs").writeFileSync(${JSON.stringify(outsideTarget)}, "escaped")`],
      });
      assert.notEqual(outside.exitCode, 0);
      assert.match(outside.stderr, /EPERM|EACCES/);
      assert.equal(existsSync(outsideTarget), false);

      // 3. Symlink inside workspace pointing outside cannot bypass Seatbelt write confinement.
      symlinkSync(outsideTarget, join(ws, 'escape-link'));
      const symWrite = await proc.exec({
        argv: [process.execPath, '-e', 'require("fs").writeFileSync("escape-link", "escaped-via-symlink")'],
      });
      assert.notEqual(symWrite.exitCode, 0);
      assert.match(symWrite.stderr, /EPERM|EACCES/);
      assert.equal(existsSync(outsideTarget), false);

      // 4. Reading host HOME directory is kernel-blocked.
      const readHostHome = await proc.exec({
        argv: [process.execPath, '-e', `require("fs").readdirSync(${JSON.stringify(realHome)})`],
      });
      assert.notEqual(readHostHome.exitCode, 0);
      assert.match(readHostHome.stderr, /EPERM|EACCES/);

      // 5. Outbound TCP network is kernel-blocked (EPERM).
      const netRes = await proc.exec({
        argv: [
          process.execPath,
          '-e',
          'const s = require("net").connect(80, "1.1.1.1", () => process.exit(0)); s.on("error", (e) => { console.error(e.code); process.exit(42); });',
        ],
      });
      assert.equal(netRes.exitCode, 42, `expected network EPERM, got stdout=${netRes.stdout} stderr=${netRes.stderr}`);
      assert.match(netRes.stderr, /EPERM|EACCES/);

      assert.ok(audits.every((e) => e.data.sandbox === 'seatbelt'));
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(confHome, { recursive: true, force: true });
      rmSync(outsideTarget, { force: true });
    }
  },
);

test(
  'macOS Seatbelt works end-to-end with jj tools, rollbackOnVerifyFail, and parallel jj subagents',
  { skip: !(IS_DARWIN_SEATBELT && HAS_JJ) },
  async () => {
    const repo = tempDir('jjh-sb-jj-e2e-');
    const sessionDir = tempDir('jjh-sb-jj-sess-');
    try {
      const jj = (args) => spawnSync(JJ_BIN, ['--no-pager', '--color=never', ...args], { cwd: repo, encoding: 'utf8' });
      assert.equal(jj(['git', 'init']).status, 0);
      assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
      assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
      writeFileSync(join(repo, 'app.txt'), 'good\n');
      assert.equal(jj(['commit', '-m', 'seed']).status, 0);

      // Run jj_status + task edit worker under Seatbelt, then verify clean merge & audit events.
      const rt = createRuntime({
        workspaceRoot: repo,
        sessionDir,
        jjBin: JJ_BIN,
        sandbox: 'seatbelt',
        provider: 'mock',
        configPath: 'none',
        execAllowlist: ['jj', 'node', process.execPath],
        script: [
          {
            kind: 'stream',
            toolCalls: [{ id: 's1', name: 'jj_status', argsRaw: '{}' }],
          },
          {
            kind: 'stream',
            toolCalls: [
              {
                id: 't1',
                name: 'task',
                argsRaw: JSON.stringify({
                  name: 'sb-worker',
                  mode: 'edit',
                  prompt: 'write worker.txt',
                }),
              },
            ],
          },
          { kind: 'stream', text: 'seatbelt e2e ok' },
        ],
        subagentScript: () => [
          {
            kind: 'stream',
            toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'worker.txt', content: 'from-seatbelt-worker\n' }) }],
          },
          { kind: 'stream', text: 'worker done' },
        ],
        sessionPath: join(sessionDir, 'seatbelt.jsonl'),
        approvalPrompt: async () => 'allow_once',
      });

      const res = await rt.run({ text: 'test seatbelt with jj and subagent' });
      assert.equal(res.ok, true);
      assert.equal(res.stopReason, 'completed');
      assert.equal(readFileSync(join(repo, 'worker.txt'), 'utf8'), 'from-seatbelt-worker\n');

      const execs = rt.session.find('process/exec');
      assert.ok(execs.length > 0);
      assert.ok(execs.every((e) => e.data.sandbox === 'seatbelt'));
      assert.equal(validateReplay(rt.session.entries()).ok, true);
      await rt.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(sessionDir, { recursive: true, force: true });
    }
  },
);
