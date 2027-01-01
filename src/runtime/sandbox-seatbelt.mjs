// macOS Seatbelt (`sandbox-exec`) backend behind the Process seam. Same interface as LocalProcess
// and DockerProcess; zero tool changes. Confines writes to the workspace + confined HOME/TMPDIR,
// blocks reads of the host user's HOME (~/.ssh, ~/.aws, ~/.jjh, etc.), and denies network by default.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import {
  isCommandAllowed,
  ProcessError,
  resolveCommandPath,
  spawnCapture,
} from './process-local.mjs';

export const DEFAULT_SEATBELT_BIN = '/usr/bin/sandbox-exec';

// realpath of the nearest existing ancestor plus the not-yet-created tail, so /var vs /private/var
// symlinks do not disagree with macOS kernel-resolved paths.
function realpathLoose(path) {
  let current = resolve(path);
  const tail = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(basename(current));
    current = parent;
  }
  try {
    return join(realpathSync(current), ...tail);
  } catch {
    return resolve(path);
  }
}

export function sbplQuote(value) {
  const s = String(value ?? '');
  if (/[\0\r\n]/.test(s)) {
    throw new ProcessError('SEATBELT_INVALID_PATH', 'seatbelt profile paths must not contain NUL or newlines');
  }
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// If `root` is a secondary `jj workspace add` checkout, `.jj/repo` is a text file pointing at the
// main repository's `.jj/repo` directory (and colocated `.git` dir via `store/git_target`).
// Returning those resolved directories lets `jj` operate in subagent workspaces under Seatbelt.
export function resolveSecondaryJjPaths(root) {
  const extra = [];
  const repoFile = join(root, '.jj', 'repo');
  try {
    if (!existsSync(repoFile) || !statSync(repoFile).isFile()) return extra;
    const rawTarget = readFileSync(repoFile, 'utf8').trim();
    if (!rawTarget) return extra;
    const target = resolve(dirname(repoFile), rawTarget);
    if (!existsSync(target) || !statSync(target).isDirectory()) return extra;
    const realRepo = realpathSync(target);
    extra.push(realRepo);
    const gitTargetFile = join(realRepo, 'store', 'git_target');
    if (existsSync(gitTargetFile) && statSync(gitTargetFile).isFile()) {
      const rawGit = readFileSync(gitTargetFile, 'utf8').trim();
      if (rawGit) {
        const gitPath = resolve(dirname(gitTargetFile), rawGit);
        if (existsSync(gitPath) && statSync(gitPath).isDirectory()) {
          extra.push(realpathSync(gitPath));
        }
      }
    }
  } catch {
    /* not a secondary jj workspace or unreadable pointer */
  }
  return [...new Set(extra)];
}

function collectToolchainReadPaths({ pathEnv, resolvedBin, realHome }) {
  const forbidden = new Set([
    '/',
    '/Users',
    '/home',
    '/tmp',
    '/private',
    '/private/tmp',
    '/var',
    '/private/var',
    ...(realHome ? [realHome] : []),
  ]);
  const reads = new Set();
  const isUnderHome = (p) => Boolean(realHome && p.startsWith(`${realHome}/`));

  const addIfSafe = (dir, { allowParentPrefix = false } = {}) => {
    if (!dir || forbidden.has(dir)) return;
    if (isUnderHome(dir)) reads.add(dir);
    if (allowParentPrefix && dir.endsWith('/bin')) {
      const parent = dirname(dir);
      const grand = dirname(parent);
      // Only widen to toolchain prefix (e.g. ~/.local/node-v24.../ or ~/.nvm/versions/node/v24/),
      // never to realHome itself or a direct container like ~/.local if not needed.
      if (!forbidden.has(parent) && grand !== realHome && grand !== '/Users' && isUnderHome(parent)) {
        reads.add(parent);
      }
    }
  };

  for (const entry of String(pathEnv ?? '/usr/bin:/bin').split(':')) {
    if (!entry || !existsSync(entry)) continue;
    try {
      addIfSafe(realpathSync(entry));
    } catch {
      /* ignore unresolvable PATH entry */
    }
  }
  if (resolvedBin) {
    addIfSafe(dirname(resolvedBin), { allowParentPrefix: true });
  }
  return [...reads];
}

function collectAncestorDirs(paths) {
  const set = new Set(['/']);
  for (const p of paths) {
    let cur = dirname(resolve(p));
    while (cur && cur !== '/' && !set.has(cur)) {
      set.add(cur);
      cur = dirname(cur);
    }
  }
  return [...set].sort();
}

/**
 * Pure SBPL profile generator (deny-default).
 * - Denies all writes except `workspaceRoot`, `confinedHome`, `extraWritePaths`, and `/dev/null|zero|dtracehelper`.
 * - Denies reads under `hostHome` (e.g. `~/.ssh`, `~/.aws`, `~/.jjh/sessions`), re-allowing only
 *   `workspaceRoot`, `confinedHome`, `extraReadPaths`, and ancestor metadata literals.
 * - Denies all network access unless `network === 'allow'`.
 */
export function buildSeatbeltProfile({
  workspaceRoot,
  confinedHome = null,
  hostHome = null,
  extraReadPaths = [],
  extraWritePaths = [],
  network = 'none',
}) {
  if (!workspaceRoot) throw new ProcessError('SEATBELT_INVALID_PATH', 'workspaceRoot is required');
  const writePaths = [...new Set([workspaceRoot, ...(confinedHome ? [confinedHome] : []), ...extraWritePaths])];
  const readPaths = [...new Set([...writePaths, ...extraReadPaths])];
  const metadataAncestors = collectAncestorDirs(readPaths);

  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow ipc-posix-shm-read*)',
    ...(network === 'allow' ? ['(allow network*)'] : []),
    '(allow file-read*)',
  ];

  if (hostHome) {
    lines.push(`(deny file-read* (subpath ${sbplQuote(hostHome)}))`);
    lines.push(`(allow file-read-metadata ${metadataAncestors.map((p) => `(literal ${sbplQuote(p)})`).join(' ')})`);
    lines.push(`(allow file-read* ${readPaths.map((p) => `(subpath ${sbplQuote(p)})`).join(' ')})`);
  }

  lines.push(
    `(allow file-write* ${writePaths.map((p) => `(subpath ${sbplQuote(p)})`).join(' ')} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper"))`,
  );

  return lines.join('\n');
}

export class SeatbeltProcess {
  constructor({
    root,
    allowlist,
    audit = () => {},
    env,
    seatbeltBin = DEFAULT_SEATBELT_BIN,
    network = 'none',
    timeoutMs = 30000,
    maxBufferBytes = 1024 * 1024,
    killGraceMs = 300,
    spawnFn = spawn,
    rewriter = null,
    platform = process.platform,
    hostHome = undefined,
  }) {
    if (platform !== 'darwin') {
      throw new ProcessError(
        'SEATBELT_UNSUPPORTED',
        `--sandbox seatbelt is only supported on macOS (darwin), got "${platform}"; use --sandbox docker or --sandbox local`,
      );
    }
    this.root = realpathSync(root);
    this.allowlist = [...(allowlist ?? [])];
    this.audit = audit;
    this.env = env;
    this.seatbeltBin = seatbeltBin;
    this.network = network;
    this.timeoutMs = timeoutMs;
    this.maxBufferBytes = maxBufferBytes;
    this.killGraceMs = killGraceMs;
    this.spawnFn = spawnFn;
    this.rewriter = rewriter;
    this.platform = platform;
    const rawHostHome = hostHome !== undefined ? hostHome : homedir();
    this.hostHome = rawHostHome ? realpathLoose(rawHostHome) : null;
    this.kind = 'seatbelt';
  }

  _confinedHome() {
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
    const confinedHome = this._confinedHome();
    const childEnv = {
      ...(this.env ?? {}),
      ...(confinedHome ? { HOME: confinedHome, TMPDIR: join(confinedHome, 'tmp') } : {}),
    };

    let effectiveArgv = argv;
    let rewritten = false;
    if (this.rewriter) {
      const rw = await this.rewriter.rewrite(argv, { cwd: cwdInfo.abs, env: childEnv, signal });
      if (rw?.argv?.length) {
        effectiveArgv = rw.argv;
        rewritten = true;
      }
    }

    const resolvedBin = resolveCommandPath(effectiveArgv[0], pathEnv);
    const extraReadPaths = collectToolchainReadPaths({
      pathEnv,
      resolvedBin,
      realHome: this.hostHome,
    });
    const extraWritePaths = resolveSecondaryJjPaths(this.root);
    const profile = buildSeatbeltProfile({
      workspaceRoot: this.root,
      confinedHome,
      hostHome: this.hostHome,
      extraReadPaths,
      extraWritePaths,
      network: this.network,
    });

    const seatbeltArgv = [this.seatbeltBin, '-p', profile, ...effectiveArgv];
    const result = await spawnCapture({
      argv: seatbeltArgv,
      cwd: cwdInfo.abs,
      env: childEnv,
      timeoutMs: timeoutMs ?? this.timeoutMs,
      signal,
      stdin,
      maxBufferBytes: this.maxBufferBytes,
      killGraceMs: this.killGraceMs,
      spawnFn: this.spawnFn,
    });
    if (result.spawnError) {
      throw new ProcessError('PROCESS_SPAWN_FAILED', `failed to spawn sandbox-exec: ${result.spawnError.message}`);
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
        sandbox: 'seatbelt',
        network: this.network,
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
