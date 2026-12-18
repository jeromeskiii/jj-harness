// D2/S1: Process/Sandbox seam. argv arrays only (never a shell string), process groups, allowlist, containment.
import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';

export class ProcessError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ProcessError';
    this.code = code;
    this.details = details;
  }
}

export function isCommandAllowed(argv0, allowlist) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) return false;
  const base = basename(argv0);
  return allowlist.some((entry) => entry === argv0 || entry === base || basename(entry) === base);
}

function killGroup(pid, sig) {
  if (!pid) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      /* already dead */
    }
  }
}

// Shared captured spawn with detached process group + group kill on timeout/abort.
export function spawnCapture({
  argv,
  cwd,
  env,
  timeoutMs = 30000,
  signal,
  stdin,
  maxBufferBytes = 1024 * 1024,
  killGraceMs = 300,
  spawnFn = spawn,
}) {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    let child;
    try {
      child = spawnFn(argv[0], argv.slice(1), {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolvePromise({
        spawnError: err,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: false,
        durationMs: 0,
        truncated: { stdout: false, stderr: false },
      });
      return;
    }
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncatedStdout = false;
    let truncatedStderr = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer = null;
    let timeoutTimer = null;

    const finish = (code, sig) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener?.('abort', onAbort);
      resolvePromise({
        exitCode: code,
        signal: sig,
        stdout,
        stderr,
        timedOut,
        aborted,
        durationMs: Date.now() - started,
        truncated: { stdout: truncatedStdout, stderr: truncatedStderr },
        totalBytes: { stdout: stdoutBytes, stderr: stderrBytes },
        pid: child.pid,
      });
    };

    const terminate = (reason) => {
      if (reason === 'timeout') timedOut = true;
      if (reason === 'abort') aborted = true;
      killGroup(child.pid, 'SIGTERM');
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killGroup(child.pid, 'SIGKILL');
        }, killGraceMs);
      }
    };

    const onAbort = () => terminate('abort');
    if (signal) {
      if (signal.aborted) {
        terminate('abort');
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => terminate('timeout'), timeoutMs);
    }

    child.stdout?.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdout.length < maxBufferBytes) {
        const remaining = maxBufferBytes - stdout.length;
        const str = chunk.toString('utf8');
        if (Buffer.byteLength(str) > remaining) truncatedStdout = true;
        stdout += str.slice(0, remaining);
      } else {
        truncatedStdout = true;
      }
    });
    child.stderr?.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderr.length < maxBufferBytes) {
        const remaining = maxBufferBytes - stderr.length;
        const str = chunk.toString('utf8');
        if (Buffer.byteLength(str) > remaining) truncatedStderr = true;
        stderr += str.slice(0, remaining);
      } else {
        truncatedStderr = true;
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener?.('abort', onAbort);
      resolvePromise({
        spawnError: err,
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        aborted,
        durationMs: Date.now() - started,
        truncated: { stdout: truncatedStdout, stderr: truncatedStderr },
        pid: child.pid,
      });
    });
    child.on('close', (code, sig) => finish(code, sig));
    if (stdin !== undefined && child.stdin) {
      child.stdin.end(typeof stdin === 'string' ? stdin : JSON.stringify(stdin));
    } else {
      child.stdin?.end();
    }
  });
}

export class LocalProcess {
  constructor({
    root,
    allowlist,
    audit = () => {},
    env,
    timeoutMs = 30000,
    maxBufferBytes = 1024 * 1024,
    killGraceMs = 300,
    spawnFn = spawn,
  }) {
    this.root = realpathSync(root);
    this.allowlist = [...(allowlist ?? [])];
    this.audit = audit;
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.maxBufferBytes = maxBufferBytes;
    this.killGraceMs = killGraceMs;
    this.spawnFn = spawnFn;
    this.kind = 'local';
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
    return { abs: real, rel: rel.split('\\').join('/') || '.' };
  }

  async exec({ argv, cwd = '.', timeoutMs, signal, stdin } = {}) {
    if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== 'string')) {
      throw new ProcessError('PROCESS_INVALID_ARGV', 'argv must be a non-empty array of strings');
    }
    if (!isCommandAllowed(argv[0], this.allowlist)) {
      throw new ProcessError('PROCESS_NOT_ALLOWED', `command not in allowlist: ${argv[0]}`, { allowlist: this.allowlist });
    }
    const cwdInfo = this._resolveCwd(cwd);
    const result = await spawnCapture({
      argv,
      cwd: cwdInfo.abs,
      env: this.env,
      timeoutMs: timeoutMs ?? this.timeoutMs,
      signal,
      stdin,
      maxBufferBytes: this.maxBufferBytes,
      killGraceMs: this.killGraceMs,
      spawnFn: this.spawnFn,
    });
    if (result.spawnError) {
      throw new ProcessError('PROCESS_SPAWN_FAILED', `failed to spawn ${argv[0]}: ${result.spawnError.message}`);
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
        sandbox: 'local',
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
