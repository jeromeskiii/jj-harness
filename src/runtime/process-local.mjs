// D2/S1: Process/Sandbox seam. argv arrays only (never a shell string), process groups, allowlist, containment.
import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, mkdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const MAX_TIMER_MS = 2_147_483_647;

export class ProcessError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ProcessError';
    this.code = code;
    this.details = details;
  }
}

function hasPathSep(value) {
  return value.includes('/') || value.includes('\\');
}

function isExecutable(path) {
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a bare name via PATH, or canonicalize an explicit path. Returns null if unresolved. */
export function resolveCommandPath(cmd, pathEnv = '/usr/bin:/bin') {
  if (typeof cmd !== 'string' || cmd.length === 0) return null;
  if (hasPathSep(cmd)) {
    try {
      return realpathSync(cmd);
    } catch {
      return null;
    }
  }
  const delim = pathEnv.includes(';') && !pathEnv.includes(':') ? ';' : ':';
  for (const dir of String(pathEnv).split(delim)) {
    if (!dir) continue;
    const candidate = resolve(dir, cmd);
    if (!isExecutable(candidate)) continue;
    try {
      return realpathSync(candidate);
    } catch {
      return candidate;
    }
  }
  return null;
}

/**
 * Allowlist match against exact resolved binary paths (or bare names resolved via PATH).
 * Basename-only matching of arbitrary paths (e.g. /tmp/evil/ls vs allowlist "ls") is rejected.
 * NOTE: only argv[0] is checked. This is not a sandbox: an allowed binary (node -e, git -c, jj util exec)
 * can reach the network and write anywhere the user can. Use --sandbox seatbelt (macOS) or --sandbox docker for containment.
 */
export function isCommandAllowed(argv0, allowlist, { pathEnv = '/usr/bin:/bin' } = {}) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) return false;
  if (typeof argv0 !== 'string' || argv0.length === 0) return false;

  const resolvedArgv = resolveCommandPath(argv0, pathEnv);

  for (const entry of allowlist) {
    if (typeof entry !== 'string' || entry.length === 0) continue;
    if (entry === argv0) return true;
    const resolvedEntry = resolveCommandPath(entry, pathEnv);
    if (resolvedArgv && resolvedEntry && resolvedArgv === resolvedEntry) return true;
  }
  return false;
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
    // Never start a child for an already-aborted request: a kill-after-spawn race could let a
    // command run after the user already aborted (e.g. SIGINT arriving between tool calls).
    if (signal?.aborted) {
      resolvePromise({
        spawnError: null,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: true,
        durationMs: 0,
        truncated: { stdout: false, stderr: false },
        totalBytes: { stdout: 0, stderr: 0 },
        pid: null,
      });
      return;
    }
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
      // Node turns a delay past 2^31-1 ms into 1 ms, which would kill the command at once.
      timeoutTimer = setTimeout(() => terminate('timeout'), Math.min(timeoutMs, MAX_TIMER_MS));
    }

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (truncatedStdout) return;
      stdout += stdoutDecoder.write(chunk);
      // The cap is a byte budget, not a UTF-16 character count: multibyte output must not be
      // allowed to exceed maxBufferBytes (previously up to the size of a chunk per cap unit).
      if (Buffer.byteLength(stdout, 'utf8') > maxBufferBytes) {
        truncatedStdout = true;
        stdout = Buffer.from(stdout, 'utf8').subarray(0, maxBufferBytes).toString('utf8');
      }
    });
    child.stderr?.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (truncatedStderr) return;
      stderr += stderrDecoder.write(chunk);
      if (Buffer.byteLength(stderr, 'utf8') > maxBufferBytes) {
        truncatedStderr = true;
        stderr = Buffer.from(stderr, 'utf8').subarray(0, maxBufferBytes).toString('utf8');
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
    rewriter = null,
  }) {
    this.root = realpathSync(root);
    this.allowlist = [...(allowlist ?? [])];
    this.audit = audit;
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.maxBufferBytes = maxBufferBytes;
    this.killGraceMs = killGraceMs;
    this.spawnFn = spawnFn;
    this.rewriter = rewriter;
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
    const pathEnv = this.env?.PATH ?? '/usr/bin:/bin';
    if (!isCommandAllowed(argv[0], this.allowlist, { pathEnv })) {
      throw new ProcessError('PROCESS_NOT_ALLOWED', `command not in allowlist: ${argv[0]}`, { allowlist: this.allowlist });
    }
    const cwdInfo = this._resolveCwd(cwd);
    // Children write to $HOME (jj repo metadata, caches): make sure the confined HOME exists.
    // Created lazily here so read-only runtimes leave no directories behind.
    if (typeof this.env?.HOME === 'string' && this.env.HOME.length > 0) {
      try {
        mkdirSync(this.env.HOME, { recursive: true });
      } catch {
        /* best-effort confined HOME */
      }
    }
    let effectiveArgv = argv;
    let rewritten = false;
    if (this.rewriter) {
      const rw = await this.rewriter.rewrite(argv, { cwd: cwdInfo.abs, env: this.env, signal });
      if (rw?.argv?.length) {
        effectiveArgv = rw.argv;
        rewritten = true;
      }
    }
    const result = await spawnCapture({
      argv: effectiveArgv,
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
      throw new ProcessError('PROCESS_SPAWN_FAILED', `failed to spawn ${effectiveArgv[0]}: ${result.spawnError.message}`);
    }
    const out = {
      argv: effectiveArgv,
      ...(rewritten ? { requestedArgv: argv } : {}),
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
        argv: effectiveArgv,
        ...(rewritten ? { requestedArgv: argv } : {}),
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
