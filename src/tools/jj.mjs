// jj-native helpers shared by the jj_* tools: conflict surfacing and undo-target resolution.
import { lastCheckpoint } from '../session/jj-checkpoints.mjs';

export const jjBase = (ctx) => [ctx?.config?.jjBin ?? 'jj', '--no-pager', '--color=never'];

/** Parse `jj resolve --list` output: "<path>    <N>-sided conflict" per line. */
export function parseConflictList(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const m = /^(.*?)\s{2,}(.+)$/.exec(line);
      return m ? { path: m[1], description: m[2] } : { path: line, description: 'conflict' };
    });
}

/** Parse `change_id.short() \t is_working_copy \t description.first_line()` lines. */
export function parseConflictedRevisions(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [changeId, workingCopy, ...rest] = line.split('\t');
      return { changeId, workingCopy: workingCopy === 'true', description: rest.join('\t') };
    });
}

/**
 * Structured conflict state for the working copy and the mutable stack, so the model does not
 * have to notice "(conflict)" markers in free-form status text. A clean tree costs one extra,
 * always-successful jj call; `jj resolve --list` (which exits 2 when clean) only runs when the
 * working copy is known to be conflicted.
 * `hasConflicts` is null when the check itself failed (never silently "clean").
 */
export async function readConflicts(ctx) {
  const base = jjBase(ctx);
  const run = (argv) => ctx.process.exec({ argv: [...base, ...argv], cwd: '.', signal: ctx.signal });
  const failed = (message) => ({
    hasConflicts: null,
    conflicts: [],
    conflictedRevisions: [],
    conflictCheckError: String(message || 'conflict check failed').slice(0, 300),
  });
  const revs = await run([
    'log', '--no-graph', '-r', 'conflicts() & mutable()',
    '-T', 'change_id.short() ++ "\\t" ++ current_working_copy ++ "\\t" ++ description.first_line() ++ "\\n"',
  ]);
  if (revs.exitCode !== 0 || revs.timedOut || revs.aborted) return failed(revs.stderr);
  const revisions = parseConflictedRevisions(revs.stdout);
  let conflicts = [];
  if (revisions.some((r) => r.workingCopy)) {
    const resolve = await run(['resolve', '--list']);
    if (resolve.exitCode !== 0) return failed(resolve.stderr);
    conflicts = parseConflictList(resolve.stdout);
  }
  return {
    hasConflicts: revisions.length > 0,
    conflicts,
    conflictedRevisions: revisions.map(({ changeId, description }) => ({ changeId, description })),
  };
}

// `--message=<text>` (one token) keeps a message that starts with '-' from being read as a flag; no editor is opened.
export function describeArgv(args, ctx) {
  const argv = [...jjBase(ctx), 'describe', `--message=${args.message}`];
  if (args.revset) argv.push(`-r=${args.revset}`);
  return argv;
}

// ---------- shipping helpers: validation, argv builders, and structured push errors ----------

const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f]/;
const BAD_BOOKMARK_CHARS_RE = /[~^:?*[\]\\]/;
const REMOTE_NAME_RE = /^[A-Za-z0-9._-]+$/;

// Dangerous revset patterns that can rewrite root, immutable history, or the entire repository.
const DANGEROUS_REBASE_RE = [
  [/\ball\s*\(\s*\)/i, 'all() selects the entire repository'],
  [/\bimmutable(?:_heads)?\s*\(/i, 'immutable()/immutable_heads() targets immutable history'],
  [/\bvisible_heads\s*\(\s*\)/i, 'visible_heads() targets every head in the repository'],
];

export function validateBookmarkName(name) {
  if (typeof name !== 'string' || !name) return 'bookmark name must be a non-empty string';
  if (name.length > 200) return 'bookmark name must be at most 200 chars';
  if (CONTROL_OR_SPACE_RE.test(name)) return 'bookmark name cannot contain whitespace or control characters';
  if (name.startsWith('-')) return 'bookmark name cannot start with "-"';
  if (name.startsWith('/') || name.endsWith('/')) return 'bookmark name cannot start or end with "/"';
  if (name.includes('//') || name.includes('..') || name.includes('@{')) {
    return 'bookmark name cannot contain "//", "..", or "@{"';
  }
  if (name.endsWith('.') || name.endsWith('.lock') || name === '@') {
    return 'bookmark name cannot be "@" or end with "." or ".lock"';
  }
  if (BAD_BOOKMARK_CHARS_RE.test(name)) return 'bookmark name contains disallowed git ref characters';
  return null;
}

export function validateRemoteName(name) {
  if (typeof name !== 'string' || !name) return 'remote name must be a non-empty string';
  if (name.length > 100) return 'remote name must be at most 100 chars';
  if (name.startsWith('-')) return 'remote name cannot start with "-"';
  if (!REMOTE_NAME_RE.test(name)) return 'remote name may only contain letters, digits, ".", "_", and "-"';
  return null;
}

export function validateRevset(revset, label = 'revset') {
  if (typeof revset !== 'string' || !revset.trim()) return `${label} must be a non-empty string`;
  if (revset.length > 500) return `${label} must be at most 500 chars`;
  if (/[\x00\r\n]/.test(revset)) return `${label} cannot contain NUL or newline characters`;
  return null;
}

export function validateFilesetPath(path) {
  if (typeof path !== 'string' || !path.trim()) return 'path must be a non-empty string';
  if (/[\x00\r\n]/.test(path)) return 'path cannot contain NUL or newline characters';
  if (path.startsWith('-')) return 'path cannot start with "-"';
  if (path.startsWith('/') || path.startsWith('\\')) return 'path must be workspace-relative';
  const parts = path.split(/[\\/]+/);
  if (parts.some((p) => p === '..')) return 'path cannot traverse outside the workspace ("..")';
  return null;
}

export function rejectDangerousRebaseRevset(revset, field = 'source') {
  const basic = validateRevset(revset, field);
  if (basic) return basic;
  const trimmed = revset.trim();
  if (trimmed === '..' || trimmed === '::') {
    return `${field} revset "${trimmed}" is an unbounded range`;
  }
  if (field !== 'destination' && /\broot\s*\(\s*\)/i.test(trimmed)) {
    return `${field} revset cannot target root()`;
  }
  for (const [re, reason] of DANGEROUS_REBASE_RE) {
    if (re.test(trimmed)) return `${field} revset rejected: ${reason}`;
  }
  return null;
}

export function validateBookmarkArgs(args = {}) {
  const errors = [];
  const nameErr = validateBookmarkName(args.name);
  if (nameErr) errors.push({ path: '$.name', message: nameErr });
  if (args.action === 'delete' && args.revset !== undefined) {
    errors.push({ path: '$.revset', message: 'revset is not allowed with action "delete"' });
  } else if (args.revset !== undefined) {
    const revErr = validateRevset(args.revset, 'revset');
    if (revErr) errors.push({ path: '$.revset', message: revErr });
  }
  return errors;
}

export function bookmarkArgv(args = {}, ctx) {
  const base = jjBase(ctx);
  const action = args.action ?? 'set';
  const argv = [...base, 'bookmark', action];
  if ((action === 'create' || action === 'set') && args.revset) {
    argv.push(`-r=${args.revset}`);
  }
  if (args.name) argv.push(args.name);
  return argv;
}

export function validateSquashArgs(args = {}) {
  const errors = [];
  if (args.from !== undefined) {
    const err = validateRevset(args.from, 'from');
    if (err) errors.push({ path: '$.from', message: err });
  }
  if (args.into !== undefined) {
    const err = validateRevset(args.into, 'into');
    if (err) errors.push({ path: '$.into', message: err });
  }
  if (args.message !== undefined && args.useDestinationMessage === true) {
    errors.push({ path: '$.useDestinationMessage', message: 'cannot combine message with useDestinationMessage' });
  }
  if (Array.isArray(args.paths)) {
    args.paths.forEach((p, idx) => {
      const err = validateFilesetPath(p);
      if (err) errors.push({ path: `$.paths[${idx}]`, message: err });
    });
  }
  return errors;
}

export function squashArgv(args = {}, ctx) {
  const argv = [...jjBase(ctx), 'squash'];
  if (args.from) argv.push(`--from=${args.from}`);
  if (args.into) argv.push(`--into=${args.into}`);
  if (args.message !== undefined) argv.push(`--message=${args.message}`);
  if (args.useDestinationMessage) argv.push('--use-destination-message');
  if (args.keepEmptied) argv.push('--keep-emptied');
  if (Array.isArray(args.paths) && args.paths.length > 0) {
    argv.push('--', ...args.paths);
  }
  return argv;
}

export function validateRebaseArgs(args = {}) {
  const errors = [];
  const destErr = rejectDangerousRebaseRevset(args.destination, 'destination');
  if (destErr) errors.push({ path: '$.destination', message: destErr });

  const selectors = ['source', 'branch', 'revisions'].filter((k) => args[k] !== undefined);
  if (selectors.length > 1) {
    errors.push({
      path: '$',
      message: `specify at most one of source, branch, or revisions (got ${selectors.join(', ')})`,
    });
  }
  for (const field of selectors) {
    const err = rejectDangerousRebaseRevset(args[field], field);
    if (err) errors.push({ path: `$.${field}`, message: err });
  }
  return errors;
}

export function rebaseArgv(args = {}, ctx) {
  const argv = [...jjBase(ctx), 'rebase'];
  if (args.source) argv.push(`-s=${args.source}`);
  else if (args.branch) argv.push(`-b=${args.branch}`);
  else if (args.revisions) argv.push(`-r=${args.revisions}`);
  if (args.destination) argv.push(`-d=${args.destination}`);
  if (args.skipEmptied) argv.push('--skip-emptied');
  return argv;
}

export function validateGitPushArgs(args = {}) {
  const errors = [];
  if (args.remote !== undefined) {
    const err = validateRemoteName(args.remote);
    if (err) errors.push({ path: '$.remote', message: err });
  }
  if (args.bookmarks !== undefined) {
    if (!Array.isArray(args.bookmarks) || args.bookmarks.length === 0) {
      errors.push({ path: '$.bookmarks', message: 'bookmarks must be a non-empty array of bookmark names' });
    } else {
      args.bookmarks.forEach((b, idx) => {
        const err = validateBookmarkName(b);
        if (err) errors.push({ path: `$.bookmarks[${idx}]`, message: err });
      });
    }
  }
  if (args.change !== undefined) {
    const err = validateRevset(args.change, 'change');
    if (err) errors.push({ path: '$.change', message: err });
  }
  return errors;
}

export function gitPushArgv(args = {}, ctx) {
  const argv = [...jjBase(ctx), 'git', 'push'];
  if (args.remote) argv.push(`--remote=${args.remote}`);
  if (Array.isArray(args.bookmarks)) {
    for (const b of args.bookmarks) argv.push(`--bookmark=${b}`);
  }
  if (args.change) argv.push(`--change=${args.change}`);
  if (args.tracked) argv.push('--tracked');
  if (args.deleted) argv.push('--deleted');
  if (args.dryRun) argv.push('--dry-run');
  return argv;
}

/** Parse `jj diff --summary` lines (`M foo.mjs`, `A bar.mjs`, `D baz.mjs`) into structured items. */
export function parseDiffSummaryFiles(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const m = /^([A-Z?])\s+(.+)$/.exec(line);
      return m ? { status: m[1], path: m[2].trim() } : { status: '?', path: line };
    });
}

/** Classify `jj git push` failure output into a structured, actionable error object. */
export function classifyPushError(stderr, stdout = '') {
  const text = `${stderr ?? ''}\n${stdout ?? ''}`;
  if (
    /authentication failed|permission denied\s*\(publickey\)|could not read username|terminal prompts disabled|invalid credentials|http basic: access denied|\b401\b|\b403\b|remote:.*(permission|denied|unauthorized|forbidden)/i.test(
      text,
    )
  ) {
    return {
      category: 'auth',
      code: 'JJ_PUSH_AUTH_FAILED',
      retryable: false,
      hint: 'Git remote authentication failed. Check SSH keys, git credential helper, or remote token.',
    };
  }
  if (/contains conflicts|has conflicts|commits? with conflicts/i.test(text)) {
    return {
      category: 'conflicts',
      code: 'JJ_PUSH_CONFLICTS',
      retryable: false,
      hint: 'Refused to push conflicted commits. Resolve conflicts (use jj_conflict_hunks + fs_edit) before pushing.',
    };
  }
  if (/has no description|empty description/i.test(text)) {
    return {
      category: 'empty_description',
      code: 'JJ_PUSH_EMPTY_DESCRIPTION',
      retryable: false,
      hint: 'Refused to push a commit with an empty description. Set a message with jj_describe first.',
    };
  }
  if (/no author(?: and\/or committer)? set|name and email not configured/i.test(text)) {
    return {
      category: 'missing_author',
      code: 'JJ_PUSH_MISSING_AUTHOR',
      retryable: false,
      hint: 'Refused to push a commit without author/committer identity. Configure user.name and user.email (or JJ_USER / JJ_EMAIL).',
    };
  }
  if (/no matching remotes|no git remotes to push to|remote .* not found|no such remote/i.test(text)) {
    return {
      category: 'no_remote',
      code: 'JJ_PUSH_NO_REMOTE',
      retryable: false,
      hint: 'No matching git remote configured. Check configured remotes or pass a valid remote name.',
    };
  }
  if (
    /non-fast-forward|fetch first|stale info|unexpected.*target|refused to update|remote.*has moved|diverged|protected branch|side-band|pre-receive hook declined|failed to push some refs/i.test(
      text,
    )
  ) {
    return {
      category: 'rejected',
      code: 'JJ_PUSH_REJECTED',
      retryable: false,
      hint: 'Push was rejected by the remote. Run `jj git fetch`, rebase onto the updated remote bookmark, and retry.',
    };
  }
  if (/could not resolve host|connection refused|connection reset|timed out|unable to access|network is unreachable|tls|ssl/i.test(text)) {
    return {
      category: 'network',
      code: 'JJ_PUSH_NETWORK_ERROR',
      retryable: true,
      hint: 'Network error contacting the git remote. Check connectivity and retry.',
    };
  }
  if (/no bookmarks.*push|nothing to push|won't push/i.test(text)) {
    return {
      category: 'nothing_to_push',
      code: 'JJ_PUSH_NOTHING_TO_PUSH',
      retryable: false,
      hint: 'Nothing eligible to push. Create or move a bookmark with jj_bookmark first.',
    };
  }
  return {
    category: 'unknown',
    code: 'JJ_PUSH_FAILED',
    retryable: false,
    hint: 'jj git push failed. Inspect stderr for details.',
  };
}

/**
 * Decide what jj_undo runs. With no opId it targets the last recorded mutation (the checkpoint
 * taken before it); plain `jj undo` is only a fallback because the latest op is usually just a
 * working-copy snapshot, not the edit the model wants to take back.
 */
export function resolveUndo(args, ctx, { strict = false } = {}) {
  if (args?.opId) return { kind: 'op', opId: args.opId };
  const checkpoint = lastCheckpoint(ctx?.session?.events ?? []);
  if (checkpoint) return { kind: 'last_mutation', opId: checkpoint.opId, checkpoint };
  if (strict && args?.target === 'last_mutation') return { kind: 'none' };
  return { kind: 'undo' };
}

export function undoArgv(plan, ctx) {
  const base = jjBase(ctx);
  return plan.opId ? [...base, 'op', 'restore', plan.opId] : [...base, 'undo'];
}

const MARKER_START = /^(<{7,})(?: (.*))?$/;
const SECTION = [
  ['side', /^(\+{7,})(?: (.*))?$/],
  ['base', /^(-{7,})(?: (.*))?$/],
  ['diff', /^(%{7,}) diff from: (.*)$/],
  ['git-base', /^(\|{7,})(?: (.*))?$/],
  ['git-divider', /^(={7,})$/],
];

/**
 * Parse jj conflict markers out of file text into structured hunks (read-only, pure).
 * Handles jj's "diff" (default) and "snapshot" marker styles and the "git" style. Marker length is
 * variable (jj lengthens it when file content contains marker-like lines), so an end marker only
 * closes a hunk whose start marker has the same length.
 * Each hunk: { index, startLine, endLine, style, label, sections: [{ kind, label, from?, to?, lines }] }
 * kinds: `side` (full content of one side), `base` (the common ancestor content), `diff` (changes from
 * `from` to `to`, lines keep their leading ' ', '+' or '-'). `unterminated` marks a hunk with no end marker.
 */
export function parseConflictHunks(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const hunks = [];
  for (let i = 0; i < lines.length; i++) {
    const start = MARKER_START.exec(lines[i]);
    if (!start) continue;
    const markerLen = start[1].length;
    const endRe = new RegExp(`^>{${markerLen}}(?: (.*))?$`);
    const hunk = { index: hunks.length + 1, startLine: i + 1, endLine: null, style: 'jj', label: start[2] ?? '', sections: [] };
    let current = null;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const end = endRe.exec(lines[j]);
      if (end) {
        if (hunk.style === 'git' && current) current.label = end[1] ?? '';
        break;
      }
      let matched = false;
      for (const [kind, re] of SECTION) {
        const m = re.exec(lines[j]);
        if (!m || m[1].length !== markerLen) continue;
        matched = true;
        if (kind === 'git-base') {
          hunk.style = 'git';
          current = { kind: 'base', label: m[2] ?? '', lines: [] };
        } else if (kind === 'git-divider') {
          current = { kind: 'side', label: '', lines: [] };
        } else if (kind === 'diff') {
          current = { kind: 'diff', label: m[2], from: m[2], to: '', lines: [] };
        } else {
          current = { kind, label: m[2] ?? '', lines: [] };
        }
        hunk.sections.push(current);
        break;
      }
      if (matched) continue;
      if (!current) {
        // git style: content before the first divider is the first side, labelled by the start marker
        hunk.style = 'git';
        current = { kind: 'side', label: hunk.label, lines: [] };
        hunk.sections.push(current);
      }
      const toMatch = current.kind === 'diff' && !current.to ? /^\\{7,}\s+to: (.*)$/.exec(lines[j]) : null;
      if (toMatch) current.to = toMatch[1];
      else current.lines.push(lines[j]);
    }
    if (j >= lines.length) hunk.unterminated = true;
    hunk.endLine = Math.min(j, lines.length - 1) + 1;
    hunks.push(hunk);
    i = Math.min(j, lines.length - 1);
  }
  return hunks;
}
