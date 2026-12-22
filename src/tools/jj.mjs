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
