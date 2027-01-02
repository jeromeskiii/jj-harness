import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './tmp-helper.mjs';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

import { LocalFs, FsError } from '../src/runtime/fs-local.mjs';
import { isCommandAllowed, LocalProcess, ProcessError } from '../src/runtime/process-local.mjs';
import { DockerProcess } from '../src/runtime/sandbox-docker.mjs';
import { Config } from '../src/runtime/config.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';

function tempWorkspace(prefix = 'jjh-seams-') {
  return makeTempDir(prefix);
}

const NODE_PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;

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
  // Symlink staying inside the root is fine for reads.
  symlinkSync(join(root, 'a.txt'), join(root, 'link-in.txt'));
  assert.equal(fs.read('link-in.txt').content, 'alpha');
  // Writes must not follow in-workspace symlinks either.
  assert.throws(() => fs.write('link-in.txt', 'pwn'), (e) => e.code === 'FS_PATH_ESCAPE');
});

test('S1 FS seam: dangling symlink and hard-link escapes are rejected on write/edit', () => {
  const root = tempWorkspace('jjh-fs-escape-');
  const outside = tempWorkspace('jjh-fs-escape-out-');
  try {
    writeFileSync(join(outside, 'target.txt'), 'outside-secret\n');
    const fs = new LocalFs({ root });

    // Dangling symlink whose target is outside the workspace: write must not create the outside file.
    const danglingOutside = join(outside, 'missing-outside.txt');
    symlinkSync(danglingOutside, join(root, 'dangling.txt'));
    assert.equal(existsSync(danglingOutside), false);
    assert.throws(() => fs.write('dangling.txt', 'pwned\n'), (e) => e.code === 'FS_PATH_ESCAPE');
    assert.equal(existsSync(danglingOutside), false, 'dangling symlink write must not create outside target');
    assert.throws(
      () => fs.edit('dangling.txt', { oldText: 'x', newText: 'y' }),
      (e) => e.code === 'FS_PATH_ESCAPE',
    );

    // Hard link to an outside file: write/edit must not mutate the external inode.
    linkSync(join(outside, 'target.txt'), join(root, 'hardlink.txt'));
    assert.throws(() => fs.write('hardlink.txt', 'pwned\n'), (e) => e.code === 'FS_HARD_LINK');
    assert.throws(
      () => fs.edit('hardlink.txt', { oldText: 'outside-secret', newText: 'pwned' }),
      (e) => e.code === 'FS_HARD_LINK',
    );
    assert.equal(readFileSync(join(outside, 'target.txt'), 'utf8'), 'outside-secret\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('S1 FS seam: read line ranges, targeted edit, and confined grep', () => {
  const root = tempWorkspace('jjh-fs-ext-');
  const outside = tempWorkspace('jjh-fs-ext-out-');
  try {
    writeFileSync(join(outside, 'secret.txt'), 'needle outside\n');
    const audits = [];
    const fs = new LocalFs({ root, audit: (e) => audits.push(e), maxReadBytes: 64 });

    // Line-range read: works even when total file size exceeds maxReadBytes
    const lines = Array.from({ length: 20 }, (_, i) => `line-${String(i + 1).padStart(2, '0')}: payload`);
    writeFileSync(join(root, 'big.txt'), lines.join('\r\n') + '\r\n');
    const whole = fs.read('big.txt');
    assert.equal(whole.truncated, true);
    const tail = fs.read('big.txt', { startLine: 18, endLine: 20 });
    assert.equal(tail.truncated, false);
    assert.equal(tail.startLine, 18);
    assert.equal(tail.endLine, 20);
    assert.equal(tail.totalLines, 20);
    assert.equal(tail.content, 'line-18: payload\nline-19: payload\nline-20: payload');

    const pastEof = fs.read('big.txt', { startLine: 99 });
    assert.equal(pastEof.content, '');
    assert.equal(pastEof.endLine, 0);
    assert.equal(pastEof.totalLines, 20);
    assert.throws(() => fs.read('big.txt', { startLine: 5, endLine: 3 }), (e) => e.code === 'FS_INVALID_RANGE');

    // Targeted edit: exact match, ambiguity guard, replaceAll, containment, audit event
    const fs2 = new LocalFs({ root, audit: (e) => audits.push(e) });
    writeFileSync(join(root, 'code.js'), 'const a = 1;\nconst b = 1;\nreturn a + b;\n');
    assert.throws(
      () => fs2.edit('code.js', { oldText: 'missing', newText: 'x' }),
      (e) => e.code === 'FS_EDIT_NOT_FOUND',
    );
    assert.throws(
      () => fs2.edit('code.js', { oldText: '= 1;', newText: '= 2;' }),
      (e) => e.code === 'FS_EDIT_AMBIGUOUS' && e.details?.matches === 2,
    );
    assert.throws(
      () => fs2.edit('code.js', { oldText: 'const a = 1;', newText: 'const a = 1;' }),
      (e) => e.code === 'FS_EDIT_NOOP',
    );
    const single = fs2.edit('code.js', { oldText: 'const a = 1;', newText: 'const a = 42;' });
    assert.equal(single.replacements, 1);
    assert.equal(readFileSync(join(root, 'code.js'), 'utf8'), 'const a = 42;\nconst b = 1;\nreturn a + b;\n');
    assert.equal(audits.at(-1).type, 'fs/write');
    assert.equal(audits.at(-1).data.edit, true);
    assert.equal(audits.at(-1).data.replacements, 1);

    const multi = fs2.edit('code.js', { oldText: 'const ', newText: 'let ', replaceAll: true });
    assert.equal(multi.replacements, 2);
    assert.equal(readFileSync(join(root, 'code.js'), 'utf8'), 'let a = 42;\nlet b = 1;\nreturn a + b;\n');

    symlinkSync(join(outside, 'secret.txt'), join(root, 'escape.txt'));
    assert.throws(
      () => fs2.edit('escape.txt', { oldText: 'needle', newText: 'pwned' }),
      (e) => e.code === 'FS_PATH_ESCAPE',
    );

    // Confined grep: literal, case-insensitive, regex, glob filter, skips binary/ignored/escaping symlink
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(root, 'src', 'app.js'), 'export const Needle = 1;\n// needle again\n');
    writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'needle in ignored dir\n');
    writeFileSync(join(root, 'src', 'bin.dat'), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]));

    const lit = fs2.grep('needle', { caseSensitive: true });
    assert.deepEqual(lit.matches, [{ path: 'src/app.js', line: 2, text: '// needle again' }]);
    assert.equal(lit.truncated, false);

    const ci = fs2.grep('needle', { caseSensitive: false, glob: 'src/*.js' });
    assert.equal(ci.count, 2);
    assert.equal(ci.matches[0].line, 1);
    assert.equal(ci.matches[1].line, 2);

    const re = fs2.grep('let [ab] = \\d+', { regex: true, maxMatches: 1 });
    assert.equal(re.count, 1);
    assert.equal(re.truncated, true);
    assert.equal(re.matches[0].path, 'code.js');

    assert.throws(() => fs2.grep('[unclosed', { regex: true }), (e) => e.code === 'FS_INVALID_PATTERN');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('S1 Process seam: allowlist, argv array (no shell), cwd confinement, env isolation', async () => {
  const root = tempWorkspace();
  writeFileSync(join(root, 'a.txt'), 'x');
  const audits = [];
  const proc = new LocalProcess({
    root,
    allowlist: ['node'],
    env: { PATH: NODE_PATH, HOME: root, SECRETLESS: 'yes' },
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

test('S1 Process seam: basename-only allowlist bypass is rejected; PATH-resolved match still works', async () => {
  const root = tempWorkspace('jjh-allow-');
  const evilDir = join(root, 'evil');
  mkdirSync(evilDir);
  // Fake "ls" binary that is not the real allowlisted ls.
  const evilLs = join(evilDir, 'ls');
  writeFileSync(evilLs, '#!/bin/sh\necho pwned\n');
  chmodSync(evilLs, 0o755);

  assert.equal(isCommandAllowed('ls', ['ls'], { pathEnv: NODE_PATH }), true);
  assert.equal(isCommandAllowed(evilLs, ['ls'], { pathEnv: NODE_PATH }), false);
  assert.equal(isCommandAllowed(process.execPath, ['node'], { pathEnv: NODE_PATH }), true);

  const proc = new LocalProcess({
    root,
    allowlist: ['ls', 'node'],
    env: { PATH: NODE_PATH, HOME: root },
  });
  await assert.rejects(
    () => proc.exec({ argv: [evilLs, '-la'] }),
    (e) => e instanceof ProcessError && e.code === 'PROCESS_NOT_ALLOWED',
  );
  const ok = await proc.exec({ argv: [process.execPath, '-e', 'process.stdout.write("ok")'] });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.stdout, 'ok');
});

test('S1 Process seam: timeout kills the whole process group', async () => {
  const root = tempWorkspace();
  const marker = join(root, 'grandchild-survived.txt');
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'alive'), 250)", ${JSON.stringify(marker)}], { stdio: 'ignore' });
    setTimeout(() => {}, 5000);
  `;
  const proc = new LocalProcess({ root, allowlist: ['node'], env: { PATH: NODE_PATH, HOME: root } });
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

test('S1 Process seam: an already-aborted request never spawns the child', async () => {
  const root = tempWorkspace();
  let spawned = 0;
  const spawnFn = () => {
    spawned++;
    throw new Error('spawn must not be called after abort');
  };
  const proc = new LocalProcess({
    root,
    allowlist: ['node'],
    env: { PATH: NODE_PATH, HOME: root },
    spawnFn,
  });
  const controller = new AbortController();
  controller.abort();
  const out = await proc.exec({ argv: [process.execPath, '-e', '1'], signal: controller.signal });
  assert.equal(spawned, 0);
  assert.equal(out.aborted, true);
  assert.equal(out.exitCode, null);
});

test('S1 Process seam: multibyte stdout respects the maxBufferBytes byte cap', async () => {
  const root = tempWorkspace();
  const proc = new LocalProcess({
    root,
    allowlist: ['node'],
    env: { PATH: NODE_PATH, HOME: root },
    maxBufferBytes: 1024,
  });
  const emoji = '😀'.repeat(1000); // 4000 UTF-8 bytes
  const over = await proc.exec({ argv: [process.execPath, '-e', `process.stdout.write(${JSON.stringify(emoji)})`] });
  assert.equal(over.truncated.stdout, true);
  assert.ok(Buffer.byteLength(over.stdout, 'utf8') <= 1024, 'stdout must stay within the byte cap');

  // Under the cap, multibyte text round-trips intact.
  const short = '😀'.repeat(10); // 40 bytes
  const under = await proc.exec({ argv: [process.execPath, '-e', `process.stdout.write(${JSON.stringify(short)})`] });
  assert.equal(under.truncated.stdout, false);
  assert.equal(under.stdout, short);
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
  const confinedHome = tempWorkspace('jjh-docker-home-');
  const localRt = createRuntime({
    workspaceRoot: localWs,
    provider: 'mock',
    configPath: 'none',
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
    childEnv: { FAKE_DOCKER_LOG: logFile, PATH: '/usr/bin:/bin', HOME: confinedHome },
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
  assert.ok(args.includes('--cap-drop'));
  assert.ok(args.includes('ALL'));
  assert.ok(args.includes('--security-opt'));
  assert.ok(args.includes('no-new-privileges'));
  assert.ok(args.includes('--memory'));
  assert.ok(args.includes('512m'));
  assert.ok(args.includes('--pids-limit'));
  assert.ok(args.includes('256'));
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('--tmpfs'));
  assert.ok(args.includes('node:24-alpine'));
  // The confined host HOME (outside the workspace) is mounted as the container HOME, never the workspace.
  assert.ok(args.includes(`${realpathSync(confinedHome)}:/home/jjh:rw`), args.join(' '));
  assert.ok(args.includes('HOME=/home/jjh'));
  assert.ok(!args.includes('HOME=/workspace'));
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

test('Week 4: Docker sandbox falls back to HOME=/workspace when no confined HOME outside the workspace is given', async () => {
  const root = tempWorkspace('jjh-docker-fallback-');
  const fakeDocker = join(root, 'fake-docker.sh');
  const logFile = join(root, 'docker-args.txt');
  writeFileSync(fakeDocker, `#!/bin/sh\nprintf '%s\\n' "$@" > "${logFile}"\n`);
  chmodSync(fakeDocker, 0o755);
  for (const env of [{ PATH: '/usr/bin:/bin' }, { PATH: '/usr/bin:/bin', HOME: root }, { PATH: '/usr/bin:/bin', HOME: 'relative/home' }]) {
    const docker = new DockerProcess({ root, allowlist: ['node'], env, dockerBin: fakeDocker });
    await docker.exec({ argv: ['node', '-e', '1'] });
    const args = readFileSync(logFile, 'utf8').split('\n');
    assert.ok(args.includes('HOME=/workspace'), JSON.stringify(env));
    assert.ok(!args.some((a) => a.endsWith(':/home/jjh:rw')));
  }
});

test('Week 4: Docker sandbox rejects cwd that escapes via symlink', async () => {
  const root = tempWorkspace('jjh-docker-cwd-');
  const outside = tempWorkspace('jjh-docker-cwd-out-');
  try {
    mkdirSync(join(outside, 'secret-dir'));
    symlinkSync(join(outside, 'secret-dir'), join(root, 'escape-cwd'));
    const docker = new DockerProcess({
      root,
      allowlist: ['node'],
      env: { PATH: NODE_PATH },
      dockerBin: 'docker',
    });
    await assert.rejects(
      () => docker.exec({ argv: ['node', '-e', '1'], cwd: 'escape-cwd' }),
      (e) => e instanceof ProcessError && e.code === 'PROCESS_CWD_ESCAPE',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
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

const DOCKER_JJ_IMAGE = process.env.JJH_DOCKER_JJ_IMAGE || 'jj-harness-sandbox:local';
const HAS_DOCKER_JJ =
  Boolean(process.env.JJH_DOCKER_JJ_IMAGE) ||
  (spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0 &&
    spawnSync('docker', ['image', 'inspect', DOCKER_JJ_IMAGE], { stdio: 'ignore' }).status === 0);

test(
  'Week 4: Docker sandbox image with jj runs jj_status and jj_log inside container with zero tool changes',
  { skip: !HAS_DOCKER_JJ },
  async () => {
    const ws = tempWorkspace('jjh-docker-jj-');
    const sessDir = tempWorkspace('jjh-docker-jj-sess-');
    const home = tempWorkspace('jjh-docker-jj-home-');
    try {
      const userArgs =
        typeof process.getuid === 'function' && typeof process.getgid === 'function'
          ? ['--user', `${process.getuid()}:${process.getgid()}`]
          : [];
      const init = spawnSync(
        'docker',
        [
          'run',
          '--rm',
          ...userArgs,
          '--network',
          'none',
          '-e',
          'HOME=/home/jjh',
          '-v',
          `${ws}:/workspace:rw`,
          '-v',
          `${home}:/home/jjh:rw`,
          '-w',
          '/workspace',
          DOCKER_JJ_IMAGE,
          'sh',
          '-c',
          'jj git init && jj config set --repo user.name test && jj config set --repo user.email t@e.com && printf "hi\\n" > a.txt && jj commit -m "in-container" && printf "pending\\n" > b.txt',
        ],
        { encoding: 'utf8' },
      );
      assert.equal(init.status, 0, init.stderr);

      const rt = createRuntime({
        workspaceRoot: ws,
        provider: 'mock',
        script: [
          { kind: 'stream', toolCalls: [{ id: 's1', name: 'jj_status', argsRaw: '{}' }] },
          { kind: 'stream', toolCalls: [{ id: 'l1', name: 'jj_log', argsRaw: JSON.stringify({ limit: 5 }) }] },
          { kind: 'stream', text: 'jj in docker ok' },
        ],
        sessionPath: join(sessDir, 'session.jsonl'),
        sandbox: 'docker',
        dockerImage: DOCKER_JJ_IMAGE,
        jjBin: 'jj',
        childEnv: { HOME: home },
      });
      const res = await rt.run({ text: 'inspect jj in docker' });
      assert.equal(res.ok, true);
      const results = rt.session.find('tool/result').map((e) => e.data);
      assert.match(results[0].content, /b\.txt/);
      assert.match(results[1].content, /in-container/);
      const execs = rt.session.find('process/exec');
      assert.equal(execs.length, 3, 'jj_status = status + conflicts() revset (clean tree); jj_log = 1');
      assert.ok(execs.every((e) => e.data.sandbox === 'docker' && e.data.exitCode === 0));
      // jj's per-repo config lives in the confined HOME, not in the worktree (where jj would track it).
      assert.equal(existsSync(join(ws, '.config')), false, 'no jj config written into the workspace');
      assert.doesNotMatch(results[0].content, /\.config\/jj/);
      assert.ok(existsSync(join(home, '.config', 'jj', 'repos')), 'per-repo config persisted in the confined HOME');
      assert.ok(results.every((r) => !/Per-repo config not found/.test(r.content)), 'init and run share one confined HOME');
      assert.equal(validateReplay(rt.session.entries()).ok, true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(sessDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test(
  'Week 4: Docker sandbox image with Blood runs blood check inside container with zero tool changes',
  { skip: !HAS_DOCKER_JJ },
  async () => {
    const ws = tempWorkspace('jjh-docker-blood-');
    const sessDir = tempWorkspace('jjh-docker-blood-sess-');
    const home = tempWorkspace('jjh-docker-blood-home-');
    try {
      writeFileSync(join(ws, 'package.blood'), 'Package { name: "hello" }\n');
      mkdirSync(join(ws, 'src'), { recursive: true });
      writeFileSync(
        join(ws, 'src/main.blood'),
        'namespace hello\npub fn add(a: u64, b: u64) -> u64 { a + b }\n\ntest "adds" {\n    assert add(1, 2) == 3\n}\n',
      );
      const rt = createRuntime({
        workspaceRoot: ws,
        provider: 'mock',
        script: [
          {
            kind: 'stream',
            toolCalls: [
              {
                id: 'b1',
                name: 'process_exec',
                argsRaw: JSON.stringify({ argv: ['blood', 'check'], cwd: '.' }),
              },
              {
                id: 'b2',
                name: 'process_exec',
                argsRaw: JSON.stringify({ argv: ['blood', 'test'], cwd: '.' }),
              },
            ],
          },
          { kind: 'stream', text: 'blood in docker ok' },
        ],
        sessionPath: join(sessDir, 'session.jsonl'),
        // Both commands write Blood's cache in the same HOME. Overlapping runs sometimes fail with
        // "source was superseded by a newer owner".
        toolConcurrency: 1,
        sandbox: 'docker',
        dockerImage: DOCKER_JJ_IMAGE,
        childEnv: { HOME: home },
        approvalPrompt: async () => 'allow_once',
      });
      const res = await rt.run({ text: 'run blood in docker' });
      assert.equal(res.ok, true);
      const results = rt.session.find('tool/result');
      assert.match(results[0].data.content, /ok: check/);
      assert.match(results[1].data.content, /ok listed=0 picked=1 executed=1 passed=1/);
      const execs = rt.session.find('process/exec');
      assert.equal(execs.length, 2);
      assert.ok(execs.every((e) => e.data.sandbox === 'docker' && e.data.image === DOCKER_JJ_IMAGE && e.data.exitCode === 0));
      assert.equal(validateReplay(rt.session.entries()).ok, true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(sessDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test('D2 Config/Secrets seam: env read once, redaction of secrets and PII', () => {
  const ws = tempWorkspace('jjh-cfg-');
  try {
    const cfg = Config.load({
      workspaceRoot: ws,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: '/tmp',
        JJH_API_KEY: 'sk-supersecret123456',
        EXTRA_TOKEN: 'tok_abcdefghij',
      },
    });
    assert.equal(cfg.allowlist.includes('node'), true);
    assert.equal(cfg.allowlist.includes('jj'), true);
    assert.equal(cfg.allowlist.includes('blood'), true);
    assert.equal(cfg.allowlist.includes('blood-dev'), true);
    // --exec-allowlist / JJH_EXEC_ALLOWLIST extend the defaults instead of replacing them.
    const extended = Config.load({
      workspaceRoot: ws,
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp' },
      execAllowlist: ['blood'],
    });
    for (const cmd of ['jj', 'git', 'node', 'rg', 'ls', 'cat', 'blood']) {
      assert.equal(extended.allowlist.includes(cmd), true, `${cmd} must stay allowlisted`);
    }
    const extendedEnv = Config.load({
      workspaceRoot: ws,
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp', JJH_EXEC_ALLOWLIST: 'blood, blood-dev' },
    });
    for (const cmd of ['jj', 'git', 'node', 'rg', 'ls', 'cat', 'blood', 'blood-dev']) {
      assert.equal(extendedEnv.allowlist.includes(cmd), true, `${cmd} must stay allowlisted`);
    }
    assert.equal(Config.load({ workspaceRoot: ws, env: { PATH: '/usr/bin:/bin', HOME: '/tmp' } }).instructions, 'AGENTS.md');
    assert.equal(Config.load({ workspaceRoot: ws, env: { PATH: '/usr/bin:/bin', HOME: '/tmp' }, instructions: 'none' }).instructions, null);
    assert.equal(Config.load({ workspaceRoot: ws, env: { PATH: '/usr/bin:/bin', HOME: '/tmp', JJH_INSTRUCTIONS: 'CLAUDE.md' } }).instructions, 'CLAUDE.md');
    assert.equal(cfg.redactor.redactString('key sk-supersecret123456 here'), 'key [REDACTED:secret] here');
    assert.equal(cfg.redactor.redactString('mail me a@b.com'), 'mail me [REDACTED:email]');
    assert.equal(cfg.redactor.redactString('ghp_1234567890abcdef'), '[REDACTED:github-token]');
    const redacted = cfg.redactor.redact({ nested: ['sk-supersecret123456', { k: 'tok_abcdefghij' }] });
    assert.deepEqual(redacted, { nested: ['[REDACTED:secret]', { k: '[REDACTED:secret]' }] });
    assert.equal(cfg.childEnv.JJH_API_KEY, undefined);
    assert.equal(cfg.childEnv.EXTRA_TOKEN, undefined);
    // Host HOME must not leak into the child environment, and the confined HOME must stay
    // outside the workspace so tools writing to $HOME do not dirty the observed worktree.
    assert.ok(cfg.childEnv.HOME.startsWith(join(homedir(), '.jjh', 'home')), cfg.childEnv.HOME);
    assert.notEqual(cfg.childEnv.HOME, '/tmp');
    assert.equal(cfg.childEnv.HOME.startsWith(ws), false, `confined HOME must be outside the workspace: ${cfg.childEnv.HOME}`);
    const other = Config.load({ workspaceRoot: join(ws, 'other'), env: { PATH: '/usr/bin:/bin', HOME: '/tmp' } });
    assert.notEqual(other.childEnv.HOME, cfg.childEnv.HOME, 'confined HOME is keyed per workspace');

    const openai = Config.load({ env: { PATH: '/usr/bin:/bin', HOME: '/tmp' }, provider: 'openai' });
    assert.equal(openai.baseUrl, 'https://api.openai.com/v1');
    assert.equal(openai.model, 'gpt-4o-mini');
    const anthropic = Config.load({
      env: {
        PATH: '/usr/bin:/bin',
        HOME: '/tmp',
        ANTHROPIC_API_KEY: 'anth-secret-key-123',
        ANTHROPIC_BASE_URL: 'https://anthropic.example/v1',
      },
      provider: 'anthropic',
    });
    assert.equal(anthropic.apiKey, 'anth-secret-key-123');
    assert.equal(anthropic.baseUrl, 'https://anthropic.example/v1');
    assert.equal(anthropic.model, null, 'anthropic has no default model');
    assert.equal(Config.load({ env: { PATH: '/usr/bin:/bin', HOME: '/tmp', JJH_MODEL: 'm-x' }, provider: 'anthropic' }).model, 'm-x');
    assert.equal(anthropic.redactor.redactString('anth-secret-key-123'), '[REDACTED:secret]');

    const venice = Config.load({
      env: {
        PATH: '/usr/bin:/bin',
        HOME: '/tmp',
        VENICE_API_KEY: 'VENICE_INFERENCE_KEY_abcdefghijklmnopqrstuvwxyz0123456789ABCD',
        VENICE_BASE_URL: 'https://venice.example/api/v1',
      },
      provider: 'venice',
    });
    assert.equal(venice.apiKey, 'VENICE_INFERENCE_KEY_abcdefghijklmnopqrstuvwxyz0123456789ABCD');
    assert.equal(venice.baseUrl, 'https://venice.example/api/v1');
    assert.equal(venice.model, 'deepseek-v4-1-flash-1017-uncensored');
    const veniceDefault = Config.load({ env: { PATH: '/usr/bin:/bin', HOME: '/tmp', VENICE_API_KEY: 'k-venice-123456' }, provider: 'venice' });
    assert.equal(veniceDefault.baseUrl, 'https://api.venice.ai/api/v1');
    assert.equal(Config.load({ env: { PATH: '/usr/bin:/bin', HOME: '/tmp', VENICE_API_KEY: 'k-venice-123456' }, provider: 'venice', model: 'm-v' }).model, 'm-v');
    assert.equal(Config.load({ env: { PATH: '/usr/bin:/bin', HOME: '/tmp', OPENAI_API_KEY: 'o-key-123456' }, provider: 'venice' }).apiKey, null, 'venice never falls back to OPENAI_API_KEY');

    const explicit = Config.load({
      workspaceRoot: ws,
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp' },
      childEnv: { HOME: '/explicit-home' },
    });
    assert.equal(explicit.childEnv.HOME, '/explicit-home');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('D2 Config: a user-supplied verify command is authorized in the process allowlist', () => {
  const ws = tempWorkspace('jjh-verify-cfg-');
  try {
    const cfg = Config.load({
      workspaceRoot: ws,
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp' },
      verifyArgv: ['/usr/bin/env', 'true'],
    });
    assert.ok(cfg.allowlist.includes('/usr/bin/env'), 'verify argv[0] must be in the allowlist');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('D2 Config: optional Headroom proxy URL routes baseUrl without breaking explicit overrides', () => {
  const ws = tempWorkspace('jjh-headroom-cfg-');
  try {
    const openai = Config.load({
      workspaceRoot: ws,
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp', JJH_HEADROOM_URL: 'http://127.0.0.1:8787/' },
      provider: 'openai',
    });
    assert.equal(openai.headroomUrl, 'http://127.0.0.1:8787');
    assert.equal(openai.baseUrl, 'http://127.0.0.1:8787/v1');

    const venice = Config.load({
      workspaceRoot: ws,
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp', JJH_HEADROOM_URL: 'http://127.0.0.1:8787/v1' },
      provider: 'venice',
    });
    assert.equal(venice.baseUrl, 'http://127.0.0.1:8787/v1');

    const anthropic = Config.load({
      workspaceRoot: ws,
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp', JJH_HEADROOM_URL: 'http://127.0.0.1:8787/' },
      provider: 'anthropic',
    });
    assert.equal(anthropic.baseUrl, 'http://127.0.0.1:8787');

    const explicitBase = Config.load({
      workspaceRoot: ws,
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp', JJH_HEADROOM_URL: 'http://127.0.0.1:8787', JJH_BASE_URL: 'https://override.example/v1' },
      provider: 'openai',
    });
    assert.equal(explicitBase.baseUrl, 'https://override.example/v1');

    const explicitHeadroom = Config.load({
      workspaceRoot: ws,
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp', JJH_BASE_URL: 'https://override.example/v1' },
      provider: 'openai',
      headroomUrl: 'http://127.0.0.1:9999/',
    });
    assert.equal(explicitHeadroom.baseUrl, 'http://127.0.0.1:9999/v1');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
