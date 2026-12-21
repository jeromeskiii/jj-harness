// Week 4: Docker sandbox behind the Process seam. Same interface as LocalProcess; zero tool changes.
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import {
  isCommandAllowed,
  ProcessError,
  spawnCapture,
} from './process-local.mjs';

const DEFAULT_MEMORY = '512m';
const DEFAULT_PIDS_LIMIT = 256;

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
      '-w',
      `/workspace${cwdInfo.rel === '.' ? '' : '/' + cwdInfo.rel}`,
      '-e',
      'HOME=/workspace',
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
    if (result.timedOut || result.aborted) {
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
