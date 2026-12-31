// Week 4: Docker sandbox behind the Process seam. Same interface as LocalProcess; zero tool changes.
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import {
  isCommandAllowed,
  ProcessError,
  spawnCapture,
} from './process-local.mjs';

const DEFAULT_MEMORY = '512m';
const DEFAULT_PIDS_LIMIT = 256;
const CONTAINER_HOME = '/home/jjh';

// realpath of the nearest existing ancestor plus the not-yet-created tail, so /var vs /private/var
// style symlinks do not make a path look like it is outside the (already realpath'd) workspace root.
function realpathLoose(path) {
  let current = resolve(path);
  const tail = [];
  while (!existsSync(current)) {
    tail.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...tail);
}

export class DockerProcess {
  constructor({
    root,
    allowlist,
    audit = () => {},
    env,
    image = 'node:24-alpine',
    dockerBin = 'docker',
    network = 'none',
    memory = DEFAULT_MEMORY,
    pidsLimit = DEFAULT_PIDS_LIMIT,
    timeoutMs = 60000,
    maxBufferBytes = 1024 * 1024,
    killGraceMs = 500,
    spawnFn = spawn,
  }) {
    this.root = realpathSync(root);
    this.allowlist = [...(allowlist ?? [])];
    this.audit = audit;
    this.env = env;
    this.image = image;
    this.dockerBin = dockerBin;
    this.network = network;
    this.memory = memory;
    this.pidsLimit = pidsLimit;
    this.timeoutMs = timeoutMs;
    this.maxBufferBytes = maxBufferBytes;
    this.killGraceMs = killGraceMs;
    this.spawnFn = spawnFn;
    this.kind = 'docker';
    this._seq = 0;
  }

  // Tools that write to $HOME (jj keeps per-repo config under ~/.config/jj/repos) must not write into
  // the workspace: jj would track those files as working-copy changes. Like the local seam, the
  // container gets the confined HOME from the host (outside the workspace), mounted at a fixed path
  // so per-repo config persists across calls. Without an absolute HOME outside the workspace the
  // previous behavior (HOME=/workspace) applies.
  _homeMount() {
    const home = this.env?.HOME;
    if (typeof home !== 'string' || !isAbsolute(home)) return null;
    const real = realpathLoose(home);
    const rel = relative(this.root, real);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return null;
    mkdirSync(real, { recursive: true });
    mkdirSync(join(real, 'tmp'), { recursive: true });
    return real;
  }

  _resolveCwd(cwd = '.') {
    const candidate = isAbsolute(cwd) ? resolve(cwd) : resolve(this.root, cwd);
    const rel = relative(this.root, candidate);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new ProcessError('PROCESS_CWD_ESCAPE', `cwd escapes workspace root: ${cwd}`);
    }
    let real;
    try {
      real = realpathSync(candidate);
      const st = statSync(real);
      if (!st.isDirectory()) throw new ProcessError('PROCESS_CWD_INVALID', `cwd is not a directory: ${cwd}`);
    } catch (err) {
      if (err instanceof ProcessError) throw err;
      throw new ProcessError('PROCESS_CWD_NOT_FOUND', `cwd not found: ${cwd}`);
    }
    const realRel = relative(this.root, real);
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new ProcessError('PROCESS_CWD_ESCAPE', `cwd resolves outside workspace root: ${cwd}`);
    }
    return { abs: real, rel: realRel.split('\\').join('/') || '.' };
  }

  async exec({ argv, cwd = '.', timeoutMs, signal, stdin } = {}) {
    if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== 'string')) {
      throw new ProcessError('PROCESS_INVALID_ARGV', 'argv must be a non-empty array of strings');
    }
    const pathEnv = this.env?.PATH ?? '/usr/bin:/bin';
    if (!isCommandAllowed(argv[0], this.allowlist, { pathEnv })) {
      throw new ProcessError('PROCESS_NOT_ALLOWED', `command not in allowlist: ${argv[0]}`, { allowlist: this.allowlist });
    }
    const cwdInfo = this._resolveCwd(cwd);
    const name = `jjh-${process.pid}-${++this._seq}-${Date.now()}`;
    const userArgs =
      typeof process.getuid === 'function' && typeof process.getgid === 'function'
        ? ['--user', `${process.getuid()}:${process.getgid()}`]
        : [];
    const homeDir = this._homeMount();
    const dockerArgv = [
      this.dockerBin,
      'run',
      '--rm',
      '-i',
      ...userArgs,
      '--name',
      name,
      '--network',
      this.network,
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--memory',
      String(this.memory),
      '--pids-limit',
      String(this.pidsLimit),
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=64m',
      '--tmpfs',
      '/run:rw,noexec,nosuid,size=16m',
      '-v',
      `${this.root}:/workspace:rw`,
      ...(homeDir ? ['-v', `${homeDir}:${CONTAINER_HOME}:rw`] : []),
      '-w',
      `/workspace${cwdInfo.rel === '.' ? '' : '/' + cwdInfo.rel}`,
      '-e',
      `HOME=${homeDir ? CONTAINER_HOME : '/workspace'}`,
      // /tmp is noexec, and Blood's test runner executes a compiled binary from TMPDIR.
      ...(homeDir ? ['-e', `TMPDIR=${CONTAINER_HOME}/tmp`] : []),
      this.image,
      ...argv,
    ];
    const result = await spawnCapture({
      argv: dockerArgv,
      cwd: this.root,
      env: this.env,
      timeoutMs: timeoutMs ?? this.timeoutMs,
      signal,
      stdin,
      maxBufferBytes: this.maxBufferBytes,
      killGraceMs: this.killGraceMs,
      spawnFn: this.spawnFn,
    });
    if (result.spawnError) {
      throw new ProcessError('PROCESS_SPAWN_FAILED', `failed to spawn docker: ${result.spawnError.message}`);
    }
    if ((result.timedOut || result.aborted) && result.pid != null) {
      // Best effort container cleanup; docker client group was already signalled.
      try {
        const cleanup = this.spawnFn(this.dockerBin, ['kill', name], { stdio: 'ignore' });
        cleanup?.on?.('error', () => {});
      } catch {
        /* ignore */
      }
    }
    const out = {
      argv,
      cwd: cwdInfo.rel,
      exitCode: result.exitCode,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      aborted: result.aborted,
      durationMs: result.durationMs,
      truncated: result.truncated,
    };
    this.audit({
      type: 'process/exec',
      data: {
        sandbox: 'docker',
        image: this.image,
        containerName: name,
        argv,
        cwd: cwdInfo.rel,
        exitCode: out.exitCode,
        signal: out.signal,
        timedOut: out.timedOut,
        aborted: out.aborted,
        durationMs: out.durationMs,
        stdoutBytes: result.totalBytes.stdout,
        stderrBytes: result.totalBytes.stderr,
      },
    });
    return out;
  }
}
