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
