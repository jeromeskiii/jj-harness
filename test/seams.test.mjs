import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LocalFs, FsError } from '../src/runtime/fs-local.mjs';
import { LocalProcess, ProcessError } from '../src/runtime/process-local.mjs';
import { DockerProcess } from '../src/runtime/sandbox-docker.mjs';
import { Config } from '../src/runtime/config.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';

function tempWorkspace(prefix = 'jjh-seams-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('S1 FS seam: path containment, writes, reads and globs stay inside root', () => {
  const root = tempWorkspace();
  const outside = tempWorkspace('jjh-outside-');
  writeFileSync(join(outside, 'secret.txt'), 'outside');
  writeFileSync(join(root, 'a.txt'), 'alpha');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'b.js'), 'bravo');

  const audits = [];
  const fs = new LocalFs({ root, audit: (e) => audits.push(e) });
  assert.equal(fs.read('a.txt').content, 'alpha');
  assert.equal(fs.read(join(root, 'a.txt')).path, 'a.txt');
  assert.deepEqual(fs.glob('**/*.txt'), ['a.txt']);
  assert.equal(fs.write('nested/dir/c.txt', 'charlie').path, 'nested/dir/c.txt');
  assert.equal(fs.read('nested/dir/c.txt').content, 'charlie');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].type, 'fs/write');

  assert.throws(() => fs.read('../secret.txt'), (e) => e instanceof FsError && e.code === 'FS_PATH_ESCAPE');
  assert.throws(() => fs.read(join(outside, 'secret.txt')), (e) => e.code === 'FS_PATH_ESCAPE');
  assert.throws(() => fs.write('../escape.txt', 'x'), (e) => e.code === 'FS_PATH_ESCAPE');
  assert.throws(() => fs.read('missing.txt'), (e) => e.code === 'FS_NOT_FOUND');

  // Escaping symlink is rejected for read and excluded from glob results.
  symlinkSync(join(outside, 'secret.txt'), join(root, 'link-out.txt'));
  assert.throws(() => fs.read('link-out.txt'), (e) => e.code === 'FS_PATH_ESCAPE');
  assert.ok(!fs.glob('**/*.txt').includes('link-out.txt'));
  // Symlink staying inside the root is fine.
  symlinkSync(join(root, 'a.txt'), join(root, 'link-in.txt'));
  assert.equal(fs.read('link-in.txt').content, 'alpha');
});

test('S1 Process seam: allowlist, argv array (no shell), cwd confinement, env isolation', async () => {
  const root = tempWorkspace();
  writeFileSync(join(root, 'a.txt'), 'x');
  const audits = [];
  const proc = new LocalProcess({
    root,
    allowlist: ['node'],
    env: { PATH: '/usr/bin:/bin', HOME: root, SECRETLESS: 'yes' },
    audit: (e) => audits.push(e),
  });

  // argv passed literally; shell metacharacters are not interpreted
  const literal = 'literal; echo $(hacked) `x`';
  const out = await proc.exec({
    argv: [process.execPath, '-e', 'process.stdout.write(process.argv[1])', literal],
  });
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout, literal);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].type, 'process/exec');

  // env isolation: only the config-provided env is visible
  const envOut = await proc.exec({
    argv: [process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.env))'],
  });
  const childEnv = JSON.parse(envOut.stdout);
  assert.equal(childEnv.SECRETLESS, 'yes');
  assert.equal(childEnv.JJH_API_KEY, undefined);

  await assert.rejects(
    () => proc.exec({ argv: ['sh', '-c', 'echo hi'] }),
    (e) => e instanceof ProcessError && e.code === 'PROCESS_NOT_ALLOWED',
  );
  await assert.rejects(
    () => proc.exec({ argv: [process.execPath, '-e', '1'], cwd: '../' }),
    (e) => e.code === 'PROCESS_CWD_ESCAPE',
  );
});

test('S1 Process seam: timeout kills the whole process group', async () => {
  const root = tempWorkspace();
  const marker = join(root, 'grandchild-survived.txt');
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'alive'), 250)", ${JSON.stringify(marker)}], { stdio: 'ignore' });
    setTimeout(() => {}, 5000);
  `;
  const proc = new LocalProcess({ root, allowlist: ['node'], env: { PATH: '/usr/bin:/bin', HOME: root } });
  const started = Date.now();
  const out = await proc.exec({
    argv: [process.execPath, '-e', script],
    timeoutMs: 150,
  });
  assert.equal(out.timedOut, true);
  assert.ok(Date.now() - started < 2000);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(existsSync(marker), false, 'grandchild should be killed with the process group');
});

test('Week 4: Docker sandbox sits behind the Process seam; tools unchanged', async () => {
  const root = tempWorkspace();
  const fakeDocker = join(root, 'fake-docker.sh');
  const logFile = join(root, 'docker-args.txt');
  writeFileSync(
    fakeDocker,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "$FAKE_DOCKER_LOG"\necho "docker-ran:$*"\n`,
  );
  chmodSync(fakeDocker, 0o755);

  const script = [
    {
      kind: 'stream',
      toolCalls: [{ id: 'c1', name: 'process_exec', argsRaw: JSON.stringify({ argv: ['node', '-e', 'console.log(1)'] }) }],
    },
    { kind: 'stream', text: 'done' },
  ];
  const localWs = tempWorkspace();
  const dockerWs = tempWorkspace();
  const localRt = createRuntime({
    workspaceRoot: localWs,
    provider: 'mock',
    script,
    sessionPath: join(localWs, 's.jsonl'),
    approvalPrompt: async () => 'allow_once',
  });
  const localRes = await localRt.run({ text: 'run' });
  assert.equal(localRes.ok, true);
  const localResult = localRt.session.find('tool/result')[0];
  assert.match(localResult.data.content, /1/);

  const dockerRt = createRuntime({
    workspaceRoot: dockerWs,
    provider: 'mock',
    script,
    sessionPath: join(dockerWs, 's.jsonl'),
    sandbox: 'docker',
    dockerImage: 'node:24-alpine',
    dockerBin: fakeDocker,
    childEnv: { FAKE_DOCKER_LOG: logFile, PATH: '/usr/bin:/bin' },
    approvalPrompt: async () => 'allow_once',
  });
  const dockerRes = await dockerRt.run({ text: 'run' });
  assert.equal(dockerRes.ok, true);
  const dockerResult = dockerRt.session.find('tool/result')[0];
  assert.match(dockerResult.data.content, /docker-ran/);
  const args = readFileSync(logFile, 'utf8').split('\n');
  assert.ok(args.includes('run'));
  assert.ok(args.includes('--network'));
  assert.ok(args.includes('none'));
  assert.ok(args.includes('node:24-alpine'));
  // Same tool schema list and audit event shape; zero tool changes between local and sandboxed.
  assert.deepEqual(localRt.tools.definitions(), dockerRt.tools.definitions());
  const dExec = dockerRt.session.find('process/exec')[0];
  assert.equal(dExec.data.sandbox, 'docker');
  assert.equal(dExec.data.argv[0], 'node');
  const lExec = localRt.session.find('process/exec')[0];
  assert.equal(lExec.data.sandbox, 'local');
  assert.equal(validateReplay(dockerRt.session.entries()).ok, true);
  assert.equal(validateReplay(localRt.session.entries()).ok, true);
});

const DOCKER_IMAGE = process.env.JJH_DOCKER_IMAGE || 'node:24-alpine';
const HAS_REAL_DOCKER =
  process.env.JJH_DOCKER_TEST === '1' ||
  (spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0 &&
    spawnSync('docker', ['image', 'inspect', DOCKER_IMAGE], { stdio: 'ignore' }).status === 0);

test(
  'Week 4: real Docker container executes process_exec confined to /workspace with zero tool changes',
  { skip: !HAS_REAL_DOCKER },
  async () => {
    const ws = tempWorkspace('jjh-docker-real-');
    try {
      const script = [
        {
          kind: 'stream',
          toolCalls: [
            {
              id: 'c1',
              name: 'process_exec',
              argsRaw: JSON.stringify({
                argv: [
                  'node',
                  '-e',
                  'require("fs").writeFileSync("from-docker.txt", process.cwd() + "\\n"); console.log("container-ok:" + process.cwd())',
                ],
              }),
            },
          ],
        },
        { kind: 'stream', text: 'done' },
      ];
      const rt = createRuntime({
        workspaceRoot: ws,
        provider: 'mock',
        script,
        sessionPath: join(ws, 'session.jsonl'),
        sandbox: 'docker',
        dockerImage: DOCKER_IMAGE,
        approvalPrompt: async () => 'allow_once',
      });
      const res = await rt.run({ text: 'run in docker' });
      assert.equal(res.ok, true);
      const result = rt.session.find('tool/result')[0];
      assert.match(result.data.content, /container-ok:\/workspace/);
      assert.equal(readFileSync(join(ws, 'from-docker.txt'), 'utf8'), '/workspace\n');
      const execEvt = rt.session.find('process/exec')[0];
      assert.equal(execEvt.data.sandbox, 'docker');
      assert.equal(execEvt.data.image, DOCKER_IMAGE);
      assert.equal(execEvt.data.exitCode, 0);
      assert.equal(validateReplay(rt.session.entries()).ok, true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  },
);

test('D2 Config/Secrets seam: env read once, redaction of secrets and PII', () => {
  const cfg = Config.load({
    env: {
      PATH: '/usr/bin:/bin',
      HOME: '/tmp',
      JJH_API_KEY: 'sk-supersecret123456',
      EXTRA_TOKEN: 'tok_abcdefghij',
    },
  });
  assert.equal(cfg.allowlist.includes('node'), true);
  assert.equal(cfg.allowlist.includes('jj'), true);
  assert.equal(cfg.redactor.redactString('key sk-supersecret123456 here'), 'key [REDACTED:secret] here');
  assert.equal(cfg.redactor.redactString('mail me a@b.com'), 'mail me [REDACTED:email]');
  assert.equal(cfg.redactor.redactString('ghp_1234567890abcdef'), '[REDACTED:github-token]');
  const redacted = cfg.redactor.redact({ nested: ['sk-supersecret123456', { k: 'tok_abcdefghij' }] });
  assert.deepEqual(redacted, { nested: ['[REDACTED:secret]', { k: '[REDACTED:secret]' }] });
  assert.equal(cfg.childEnv.JJH_API_KEY, undefined);
  assert.equal(cfg.childEnv.EXTRA_TOKEN, undefined);
});
