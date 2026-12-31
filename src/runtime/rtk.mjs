// RTK (Rust Token Killer) seam adapter: rewrites argv arrays through `rtk rewrite`.
// RTK is the single source of truth for filter coverage; this module only translates
// argv <-> one shell word list and fails open (original argv) on any error.
import { resolveCommandPath, spawnCapture } from './process-local.mjs';

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** Join an argv array into a POSIX shell word list (each word safely quoted). */
export function shellJoin(argv) {
  return argv
    .map((arg) => {
      if (arg === '') return "''";
      if (SAFE_WORD.test(arg)) return arg;
      return `'${arg.replace(/'/g, "'\\''")}'`;
    })
    .join(' ');
}

/**
 * Split one POSIX shell command back into argv words (single/double quotes + backslash).
 * Returns null for unquoted shell operators/redirections or unbalanced quotes: the
 * process seam executes argv arrays only, never a shell string.
 */
export function shellSplit(command) {
  if (typeof command !== 'string') return null;
  const out = [];
  let cur = '';
  let inToken = false;
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && i + 1 < command.length && /["\\$`\n]/.test(command[i + 1])) cur += command[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inToken = true;
    } else if (c === '\\') {
      if (i + 1 >= command.length) return null;
      cur += command[++i];
      inToken = true;
    } else if (c === ' ' || c === '\t' || c === '\n') {
      if (inToken) {
        out.push(cur);
        cur = '';
        inToken = false;
      }
    } else if ('|&;<>()'.includes(c)) {
      return null;
    } else {
      cur += c;
      inToken = true;
    }
  }
  if (quote !== null) return null;
  if (inToken) out.push(cur);
  return out;
}

/**
 * Create an RTK rewriter. Returns null when RTK is off or the binary is not resolvable.
 * `rewrite(argv, { cwd, env, signal })` returns `{ argv, command, original }` or null.
 */
export function createRtkRewriter({
  mode = 'auto',
  bin = 'rtk',
  pathEnv = '/usr/bin:/bin',
  timeoutMs = 2000,
  spawnFn,
} = {}) {
  if (mode === 'off') return null;
  const binPath = resolveCommandPath(bin, pathEnv);
  if (!binPath) return null;

  async function rewrite(argv, { cwd, env, signal } = {}) {
    if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== 'string')) return null;
    if (argv[0] === binPath || resolveCommandPath(argv[0], pathEnv) === binPath) return null;
    const command = shellJoin(argv);
    if (!command) return null;
    let res;
    try {
      res = await spawnCapture({
        argv: [binPath, 'rewrite', '--', command],
        cwd,
        env,
        timeoutMs,
        signal,
        maxBufferBytes: 64 * 1024,
        spawnFn,
      });
    } catch {
      return null;
    }
    if (res.spawnError || res.timedOut || res.aborted) return null;
    // 0 = allow rewrite, 3 = rewrite with host approval deferred; 1/2 = pass through.
    if (res.exitCode !== 0 && res.exitCode !== 3) return null;
    const rewritten = res.stdout.trim();
    if (!rewritten || rewritten === command) return null;
    const parts = shellSplit(rewritten);
    if (!parts || parts.length === 0) return null;
    if (parts[0] === 'rtk') parts[0] = binPath;
    return { argv: parts, command: rewritten, original: command };
  }

  return { binPath, mode, rewrite };
}
