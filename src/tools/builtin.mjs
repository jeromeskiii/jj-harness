// D2: Tools call seams only (ctx.fs / ctx.process); never providers or fs directly.
import { normalize } from 'node:path';
import { ToolError, TOOL_CODES } from './registry.mjs';
import {
  bookmarkArgv,
  classifyPushError,
  describeArgv,
  gitPushArgv,
  parseConflictHunks,
  parseDiffSummaryFiles,
  readConflicts,
  rebaseArgv,
  resolveUndo,
  squashArgv,
  undoArgv,
  validateBookmarkArgs,
  validateGitPushArgs,
  validateRebaseArgs,
  validateSquashArgs,
} from './jj.mjs';
import {
  MAX_TODO_CONTENT,
  MAX_TODO_ID,
  MAX_TODO_ITEMS,
  TODO_STATUSES,
  formatTodoSummary,
  normalizeTodos,
} from '../session/todos.mjs';

const obj = (properties, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const jjOk = (ctx) => ctx?.config?.jjBin ?? 'jj';

function assertToolArgsValid(errors) {
  if (errors.length > 0) {
    throw new ToolError(
      TOOL_CODES.INVALID_ARGS,
      errors.map((e) => (e.path === '$' ? e.message : `${e.path}: ${e.message}`)).join('; '),
      errors,
    );
  }
}

async function probeSingleRevision(ctx, revset, label = 'revset') {
  const probe = await ctx.process.exec({
    argv: [jjOk(ctx), '--no-pager', '--color=never', 'log', '--no-graph', `-r=${revset}`, '-T', 'change_id.short() ++ "\\n"'],
    cwd: '.',
    signal: ctx.signal,
  });
  if (probe.exitCode !== 0 || probe.timedOut || probe.aborted) {
    return { ok: false, probe };
  }
  const matched = probe.stdout.split(/\r?\n/).filter(Boolean);
  if (matched.length !== 1) {
    throw new ToolError(TOOL_CODES.INVALID_ARGS, `${label} must resolve to exactly one revision, matched ${matched.length}`);
  }
  return { ok: true, changeId: matched[0] };
}

// Same-file writes/edits in one parallel batch serialize on this key (pi's file mutation queue).
function fileMutationKey(args) {
  return normalize(String(args?.path ?? ''));
}

const IGNORE_WORKING_COPY_DOC =
  'ignoreWorkingCopy skips the working-copy snapshot: no snapshot churn, but @ may be stale. Use it only for revisions that do not depend on uncommitted edits.';

export function createBuiltinTools({ subagents = null } = {}) {
  return [
    {
      name: 'fs_read',
      description: 'Read a UTF-8 text file inside the confined workspace (optionally a 1-indexed startLine..endLine slice).',
      parameters: obj(
        {
          path: { type: 'string', minLength: 1 },
          startLine: { type: 'integer', minimum: 1 },
          endLine: { type: 'integer', minimum: 1 },
        },
        ['path'],
      ),
      tier: 'readonly',
      scope: (args) => args.path,
      async execute(args, ctx) {
        return ctx.fs.read(args.path, {
          signal: ctx.signal,
          startLine: args.startLine,
          endLine: args.endLine,
        });
      },
      renderUi(result) {
        const range =
          result.startLine !== undefined ? ` lines ${result.startLine}-${result.endLine}/${result.totalLines}` : '';
        if (result.truncated) return { summary: `read ${result.path}${range} (${result.bytes} bytes, truncated)` };
        return { summary: `read ${result.path}${range} (${result.bytes} bytes)` };
      },
    },
    {
      name: 'fs_write',
      description: 'Write UTF-8 text to a file inside the confined workspace (creates parent dirs).',
      parameters: obj({
        path: { type: 'string', minLength: 1 },
        content: { type: 'string' },
      }),
      tier: 'write',
      scope: (args) => args.path,
      mutates: true,
      concurrencyKey: fileMutationKey,
      async execute(args, ctx) {
        return ctx.fs.write(args.path, args.content, { signal: ctx.signal, scope: ctx.pathScope });
      },
      renderUi(result) {
        return { summary: `wrote ${result.path} (${result.bytes} bytes)` };
      },
    },
    {
      name: 'fs_edit',
      description:
        'Replace exact text in an existing UTF-8 file inside the confined workspace (fails if 0 matches, or >1 unless replaceAll is true).',
      parameters: obj(
        {
          path: { type: 'string', minLength: 1 },
          oldText: { type: 'string', minLength: 1 },
          newText: { type: 'string' },
          replaceAll: { type: 'boolean' },
        },
        ['path', 'oldText', 'newText'],
      ),
      tier: 'write',
      scope: (args) => args.path,
      mutates: true,
      concurrencyKey: fileMutationKey,
      async execute(args, ctx) {
        return ctx.fs.edit(args.path, {
          oldText: args.oldText,
          newText: args.newText,
          replaceAll: args.replaceAll ?? false,
          signal: ctx.signal,
          scope: ctx.pathScope,
        });
      },
      renderUi(result) {
        return { summary: `edited ${result.path} (${result.replacements} replacement${result.replacements === 1 ? '' : 's'})` };
      },
    },
    {
      name: 'fs_glob',
      description: 'List workspace files matching a glob pattern (support * and **).',
      parameters: obj({ pattern: { type: 'string', minLength: 1 } }),
      tier: 'readonly',
      async execute(args, ctx) {
        const { matches, truncated } = ctx.fs.globDetailed(args.pattern, { signal: ctx.signal });
        return { pattern: args.pattern, count: matches.length, matches, ...(truncated ? { truncated } : {}) };
      },
      renderUi(result) {
        const suffix = result.truncated ? ' (truncated)' : '';
        return { summary: `glob ${result.pattern}: ${result.count} matches${suffix}` };
      },
    },
    {
      name: 'fs_grep',
      description:
        'Search UTF-8 workspace files for a literal substring or regex (read-only, confined, skips binaries and ignored dirs).',
      parameters: obj(
        {
          pattern: { type: 'string', minLength: 1 },
          glob: { type: 'string', minLength: 1 },
          regex: { type: 'boolean' },
          caseSensitive: { type: 'boolean' },
          maxMatches: { type: 'integer', minimum: 1, maximum: 500 },
        },
        ['pattern'],
      ),
      tier: 'readonly',
      async execute(args, ctx) {
        return ctx.fs.grep(args.pattern, {
          glob: args.glob,
          regex: args.regex ?? false,
          caseSensitive: args.caseSensitive ?? true,
          maxMatches: args.maxMatches ?? 100,
          signal: ctx.signal,
        });
      },
      renderUi(result) {
        const suffix = result.truncated ? ' (truncated)' : '';
        return { summary: `grep "${result.pattern}": ${result.count} matches${suffix}` };
      },
    },
    {
      name: 'process_exec',
      description: 'Execute an allowlisted command with an argv array (no shell), confined to the workspace.',
      parameters: obj({
        argv: { type: 'array', items: { type: 'string' }, minItems: 1 },
        cwd: { type: 'string' },
        timeoutMs: { type: 'integer', minimum: 100 },
      }, ['argv']),
      tier: 'process',
      command: (args) => args.argv,
      singleton: true,
      async execute(args, ctx) {
        return ctx.process.exec({
          argv: args.argv,
          cwd: args.cwd ?? '.',
          timeoutMs: args.timeoutMs,
          signal: ctx.signal,
        });
      },
      renderUi(result) {
        const status = result.timedOut
          ? 'timeout'
          : result.aborted
            ? 'aborted'
            : `exit ${result.exitCode}`;
        return { summary: `process ${status}`, stdoutBytes: result.stdout?.length ?? 0 };
      },
    },
    {
      name: 'jj_status',
      description:
        'Show jj working-copy status read-only (Jujutsu VCS). Also returns structured conflict state: hasConflicts, conflicts[{path, description}] in the working copy, and conflictedRevisions[{changeId, description}] in the mutable stack.',
      parameters: obj({}),
      tier: 'readonly',
      command: (args, config) => [jjOk({ config }), '--no-pager', '--color=never', 'status'],
      async execute(args, ctx) {
        const out = await ctx.process.exec({
          argv: [jjOk(ctx), '--no-pager', '--color=never', 'status'],
          cwd: '.',
          signal: ctx.signal,
        });
        const result = {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr,
          timedOut: out.timedOut,
        };
        if (out.exitCode !== 0 || out.timedOut || out.aborted) return result;
        return { ...result, ...(await readConflicts(ctx)) };
      },
      renderUi(result) {
        const conflicts =
          result.hasConflicts === true
            ? `, ${result.conflicts.length} conflicted path(s)`
            : result.hasConflicts === null
              ? ', conflict check failed'
              : '';
        return { summary: `jj status exit ${result.exitCode}${conflicts}` };
      },
    },
    {
      name: 'jj_diff',
      description: 'Show jj working-copy diff read-only (Jujutsu VCS).',
      parameters: obj({ revset: { type: 'string', minLength: 1 } }, []),
      tier: 'readonly',
      async execute(args, ctx) {
        const argv = [jjOk(ctx), '--no-pager', '--color=never', 'diff', '--git'];
        if (args.revset) argv.push(`-r=${args.revset}`);
        const out = await ctx.process.exec({ argv, cwd: '.', signal: ctx.signal });
        return {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr,
          timedOut: out.timedOut,
        };
      },
      renderUi(result) {
        return { summary: `jj diff exit ${result.exitCode}` };
      },
    },
    {
      name: 'jj_log',
      description: `Show jj revision history read-only (Jujutsu VCS). ${IGNORE_WORKING_COPY_DOC}`,
      parameters: obj(
        {
          revset: { type: 'string', minLength: 1 },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          ignoreWorkingCopy: { type: 'boolean' },
        },
        [],
      ),
      tier: 'readonly',
      async execute(args, ctx) {
        const limit = args.limit ?? 10;
        const argv = [jjOk(ctx), '--no-pager', '--color=never'];
        if (args.ignoreWorkingCopy) argv.push('--ignore-working-copy');
        argv.push('log', '--no-graph', '-n', String(limit));
        if (args.revset) argv.push(`-r=${args.revset}`);
        const out = await ctx.process.exec({ argv, cwd: '.', signal: ctx.signal });
        return {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr,
          timedOut: out.timedOut,
        };
      },
      renderUi(result) {
        return { summary: `jj log exit ${result.exitCode}` };
      },
    },
    {
      name: 'jj_show',
      description: `Show one jj revision read-only: description, author and its diff against its parent (default @) (Jujutsu VCS). ${IGNORE_WORKING_COPY_DOC}`,
      parameters: obj(
        {
          revset: { type: 'string', minLength: 1 },
          ignoreWorkingCopy: { type: 'boolean' },
        },
        [],
      ),
      tier: 'readonly',
      async execute(args, ctx) {
        const argv = [jjOk(ctx), '--no-pager', '--color=never'];
        if (args.ignoreWorkingCopy) argv.push('--ignore-working-copy');
        argv.push('show', '--git');
        if (args.revset) argv.push(`-r=${args.revset}`);
        const out = await ctx.process.exec({ argv, cwd: '.', signal: ctx.signal });
        return {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr,
          timedOut: out.timedOut,
        };
      },
      renderUi(result) {
        return { summary: `jj show exit ${result.exitCode}` };
      },
    },
    {
      name: 'jj_conflict_hunks',
      description:
        'Read a conflicted file in the workspace and return its jj conflict markers as structured hunks (read-only): per hunk the line range and sections (side = full content of one side, base = common ancestor, diff = changes from one revision to another) with labels. Use jj_status to find conflicted paths. Edit the file with fs_edit/fs_write to resolve, then re-check with jj_status.',
      parameters: obj(
        {
          path: { type: 'string', minLength: 1 },
          maxHunks: { type: 'integer', minimum: 1, maximum: 100 },
        },
        ['path'],
      ),
      tier: 'readonly',
      scope: (args) => args.path,
      async execute(args, ctx) {
        const file = await ctx.fs.read(args.path, { signal: ctx.signal });
        const all = parseConflictHunks(file.content);
        const limit = args.maxHunks ?? 20;
        return {
          path: file.path,
          hunkCount: all.length,
          hunks: all.slice(0, limit),
          hunksTruncated: all.length > limit,
          fileTruncated: Boolean(file.truncated),
        };
      },
      renderUi(result) {
        return { summary: `${result.path}: ${result.hunkCount} conflict hunk(s)` };
      },
    },
    {
      name: 'jj_describe',
      description:
        'Set the description (commit message) of one jj revision, default @ (Jujutsu VCS). Rewrites that commit; jj_undo can restore it. The revset must resolve to exactly one revision. Gated per call.',
      parameters: obj(
        {
          message: { type: 'string', minLength: 1, maxLength: 10000 },
          revset: { type: 'string', minLength: 1 },
        },
        ['message'],
      ),
      tier: 'process',
      command: (args, config) => describeArgv(args, { config }),
      mutates: true,
      executionMode: 'sequential',
      async execute(args, ctx) {
        if (args.revset) {
          // `jj describe` applies one message to every revision a revset matches: require exactly one.
          const probe = await ctx.process.exec({
            argv: [jjOk(ctx), '--no-pager', '--color=never', 'log', '--no-graph', `-r=${args.revset}`, '-T', 'change_id.short() ++ "\\n"'],
            cwd: '.',
            signal: ctx.signal,
          });
          if (probe.exitCode !== 0) {
            return { exitCode: probe.exitCode, stdout: probe.stdout, stderr: probe.stderr, timedOut: probe.timedOut };
          }
          const matched = probe.stdout.split('\n').filter(Boolean).length;
          if (matched !== 1) {
            throw new ToolError(TOOL_CODES.INVALID_ARGS, `revset must resolve to exactly one revision, matched ${matched}`);
          }
        }
        const out = await ctx.process.exec({ argv: describeArgv(args, ctx), cwd: '.', signal: ctx.signal });
        return {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr,
          timedOut: out.timedOut,
        };
      },
      renderUi(result) {
        return { summary: `jj describe exit ${result.exitCode}` };
      },
    },
    {
      name: 'jj_checkpoint',
      description: 'Create a new jj change with the given description to checkpoint work (Jujutsu VCS).',
      parameters: obj({ message: { type: 'string', minLength: 1 } }),
      tier: 'process',
      command: (args, config) => [jjOk({ config }), '--no-pager', '--color=never', 'new', '-m', args.message],
      mutates: true,
      executionMode: 'sequential',
      async execute(args, ctx) {
        const out = await ctx.process.exec({
          argv: [jjOk(ctx), '--no-pager', '--color=never', 'new', '-m', args.message],
          cwd: '.',
          signal: ctx.signal,
        });
        return {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr,
          timedOut: out.timedOut,
        };
      },
      renderUi(result) {
        return { summary: `jj checkpoint exit ${result.exitCode}` };
      },
    },
    {
      name: 'jj_undo',
      description:
        'Undo jj changes. With no arguments (or target "last_mutation") restores the checkpoint recorded before the most recent mutating tool call, undoing just that edit; falls back to plain `jj undo` when no checkpoint exists. Pass opId to restore a specific operation (jj op restore).',
      parameters: obj(
        { opId: { type: 'string', minLength: 1 }, target: { type: 'string', enum: ['last_mutation'] } },
        [],
      ),
      tier: 'process',
      command: (args, config, session) => {
        const ctx = { config, session };
        return undoArgv(resolveUndo(args, ctx), ctx);
      },
      mutates: true,
      executionMode: 'sequential',
      async execute(args, ctx) {
        if (args.opId !== undefined && !/^[a-zA-Z0-9]+$/.test(args.opId)) {
          throw new ToolError(TOOL_CODES.INVALID_ARGS, `invalid jj operation id: ${args.opId}`);
        }
        const plan = resolveUndo(args, ctx, { strict: true });
        if (plan.kind === 'none') {
          throw new ToolError(TOOL_CODES.EXECUTION_FAILED, 'no recorded mutation checkpoint to undo (jj snapshots are disabled or nothing was mutated)');
        }
        const out = await ctx.process.exec({ argv: undoArgv(plan, ctx), cwd: '.', signal: ctx.signal });
        const ok = out.exitCode === 0 && !out.timedOut && !out.aborted;
        return {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr,
          timedOut: out.timedOut,
          target: plan.kind,
          ...(ok && plan.opId ? { restoredOpId: plan.opId } : {}),
          ...(ok && plan.checkpoint
            ? { undone: { toolCallId: plan.checkpoint.toolCallId, tool: plan.checkpoint.tool } }
            : {}),
        };
      },
      renderUi(result) {
        return { summary: `jj undo (${result.target ?? 'undo'}) exit ${result.exitCode}` };
      },
    },
    {
      name: 'jj_bookmark',
      description:
        'Create, move/set, or delete a Jujutsu (jj) bookmark. action="create" creates a new bookmark, action="set" creates or moves an existing bookmark to revset (default @), action="delete" marks a bookmark deleted. Gated per call; jj_undo can restore.',
      parameters: obj(
        {
          action: { type: 'string', enum: ['create', 'set', 'delete'] },
          name: { type: 'string', minLength: 1, maxLength: 200 },
          revset: { type: 'string', minLength: 1 },
        },
        ['action', 'name'],
      ),
      tier: 'process',
      command: (args, config) => bookmarkArgv(args, { config }),
      validate: (args) => validateBookmarkArgs(args),
      mutates: true,
      executionMode: 'sequential',
      async execute(args, ctx) {
        assertToolArgsValid(validateBookmarkArgs(args));
        let targetChangeId = null;
        if ((args.action === 'create' || args.action === 'set') && args.revset) {
          const check = await probeSingleRevision(ctx, args.revset, 'revset');
          if (!check.ok) {
            return {
              exitCode: check.probe.exitCode,
              stdout: check.probe.stdout,
              stderr: check.probe.stderr,
              timedOut: check.probe.timedOut,
              action: args.action,
              name: args.name,
            };
          }
          targetChangeId = check.changeId;
        }
        const out = await ctx.process.exec({ argv: bookmarkArgv(args, ctx), cwd: '.', signal: ctx.signal });
        return {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr,
          timedOut: out.timedOut,
          action: args.action,
          name: args.name,
          ...(args.revset ? { revset: args.revset } : {}),
          ...(targetChangeId ? { targetChangeId } : {}),
        };
      },
      renderUi(result) {
        return { summary: `jj bookmark ${result.action ?? ''} ${result.name ?? ''} exit ${result.exitCode}`.trim() };
      },
    },
    {
      name: 'jj_squash',
      description:
        'Squash (fold) changes from one jj revision into another (default: @ into its parent, or --from into --into). Returns a summary of folded files and any resulting conflicts. When both source and destination have descriptions, pass message or useDestinationMessage=true so jj does not open an editor. Gated per call; jj_undo can restore.',
      parameters: obj(
        {
          from: { type: 'string', minLength: 1 },
          into: { type: 'string', minLength: 1 },
          message: { type: 'string', maxLength: 10000 },
          useDestinationMessage: { type: 'boolean' },
          keepEmptied: { type: 'boolean' },
          paths: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', minLength: 1 } },
        },
        [],
      ),
      tier: 'process',
      command: (args, config) => squashArgv(args, { config }),
      validate: (args) => validateSquashArgs(args),
      mutates: true,
      executionMode: 'sequential',
      async execute(args, ctx) {
        assertToolArgsValid(validateSquashArgs(args));
        if (args.into) {
          const check = await probeSingleRevision(ctx, args.into, 'into');
          if (!check.ok) {
            return {
              exitCode: check.probe.exitCode,
              stdout: check.probe.stdout,
              stderr: check.probe.stderr,
              timedOut: check.probe.timedOut,
            };
          }
        }
        const fromRev = args.from ?? '@';
        const intoRev = args.into ?? '@-';
        const previewArgv = [jjOk(ctx), '--no-pager', '--color=never', 'diff', '--summary', `-r=${fromRev}`];
        if (Array.isArray(args.paths) && args.paths.length > 0) previewArgv.push('--', ...args.paths);
        const preview = await ctx.process.exec({ argv: previewArgv, cwd: '.', signal: ctx.signal });
        const foldedFiles = preview.exitCode === 0 ? parseDiffSummaryFiles(preview.stdout) : [];

        const out = await ctx.process.exec({ argv: squashArgv(args, ctx), cwd: '.', signal: ctx.signal });
        const baseResult = {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr,
          timedOut: out.timedOut,
          from: fromRev,
          into: intoRev,
          foldedFiles,
        };
        if (out.exitCode === 0 && !out.timedOut && !out.aborted) {
          return { ...baseResult, ...(await readConflicts(ctx)) };
        }
        if (/failed to edit description/i.test(out.stderr ?? '')) {
          return {
            ...baseResult,
            error: {
              code: 'JJ_SQUASH_DESCRIPTION_REQUIRED',
              message: 'jj squash needs a combined description when both source and destination have descriptions; pass message or useDestinationMessage=true',
            },
          };
        }
        return baseResult;
      },
      renderUi(result) {
        const files = Array.isArray(result.foldedFiles) ? result.foldedFiles.length : 0;
        const conflicts = result.hasConflicts ? `, ${result.conflicts?.length ?? 0} conflict(s)` : '';
        return { summary: `jj squash (${files} file${files === 1 ? '' : 's'}) exit ${result.exitCode}${conflicts}` };
      },
    },
    {
      name: 'jj_rebase',
      description:
        'Rebase jj revisions onto destination (-d). Specify at most one of source (-s, revision and descendants), branch (-b, whole branch), or revisions (-r, only those revisions); defaults to branch @. Rejects dangerous whole-repo/immutable revsets. Returns structured conflict state if rebase introduces conflicts. Gated per call; jj_undo can restore.',
      parameters: obj(
        {
          destination: { type: 'string', minLength: 1 },
          source: { type: 'string', minLength: 1 },
          branch: { type: 'string', minLength: 1 },
          revisions: { type: 'string', minLength: 1 },
          skipEmptied: { type: 'boolean' },
        },
        ['destination'],
      ),
      tier: 'process',
      command: (args, config) => rebaseArgv(args, { config }),
      validate: (args) => validateRebaseArgs(args),
      mutates: true,
      executionMode: 'sequential',
      async execute(args, ctx) {
        assertToolArgsValid(validateRebaseArgs(args));
        const destCheck = await probeSingleRevision(ctx, args.destination, 'destination');
        if (!destCheck.ok) {
          return {
            exitCode: destCheck.probe.exitCode,
            stdout: destCheck.probe.stdout,
            stderr: destCheck.probe.stderr,
            timedOut: destCheck.probe.timedOut,
          };
        }
        const out = await ctx.process.exec({ argv: rebaseArgv(args, ctx), cwd: '.', signal: ctx.signal });
        const result = {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr,
          timedOut: out.timedOut,
          destination: args.destination,
          destinationChangeId: destCheck.changeId,
        };
        if (out.exitCode !== 0 || out.timedOut || out.aborted) return result;
        return { ...result, ...(await readConflicts(ctx)) };
      },
      renderUi(result) {
        const conflicts = result.hasConflicts ? `, ${result.conflicts?.length ?? 0} conflict(s)` : '';
        return { summary: `jj rebase -> ${result.destination ?? '?'} exit ${result.exitCode}${conflicts}` };
      },
    },
    {
      name: 'jj_git_push',
      description:
        'Push jj bookmarks or changes to a Git remote (`jj git push`). Remote-mutating: ALWAYS requires explicit per-call approval (never auto-approved by bypass/--yes/--auto-exec). Returns structured pushError categories (auth, rejected, conflicts, empty_description, no_remote, network) on failure.',
      parameters: obj(
        {
          remote: { type: 'string', minLength: 1, maxLength: 100 },
          bookmarks: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 200 } },
          change: { type: 'string', minLength: 1 },
          tracked: { type: 'boolean' },
          deleted: { type: 'boolean' },
          dryRun: { type: 'boolean' },
        },
        [],
      ),
      tier: 'process',
      remoteMutating: true,
      command: (args, config) => gitPushArgv(args, { config }),
      validate: (args) => validateGitPushArgs(args),
      mutates: true,
      executionMode: 'sequential',
      async execute(args, ctx) {
        assertToolArgsValid(validateGitPushArgs(args));
        const out = await ctx.process.exec({ argv: gitPushArgv(args, ctx), cwd: '.', signal: ctx.signal });
        const result = {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr,
          timedOut: out.timedOut,
          dryRun: Boolean(args.dryRun),
          ...(args.remote ? { remote: args.remote } : {}),
          ...(Array.isArray(args.bookmarks) ? { bookmarks: args.bookmarks } : {}),
        };
        if (out.exitCode !== 0 && !out.timedOut && !out.aborted) {
          const pushError = classifyPushError(out.stderr, out.stdout);
          const errLines = String(out.stderr ?? '').trim().split(/\r?\n/).filter(Boolean);
          const primaryLine = errLines.find((l) => /^error:/i.test(l.trim())) ?? errLines[0] ?? '';
          return {
            ...result,
            pushError,
            error: {
              code: pushError.code,
              message: `${pushError.hint}${primaryLine ? ` (${primaryLine.trim()})` : ''}`,
              category: pushError.category,
              retryable: pushError.retryable,
              hint: pushError.hint,
            },
          };
        }
        return result;
      },
      renderUi(result) {
        const mode = result.dryRun ? ' (dry-run)' : '';
        const err = result.pushError ? ` [${result.pushError.category}]` : '';
        return { summary: `jj git push${mode} exit ${result.exitCode}${err}` };
      },
    },
    {
      name: 'task',
      description:
        'Spawn one or more parallel subagent workers in ephemeral Jujutsu (jj workspace add) checkouts. Each worker gets its own isolated working copy, session log, and verify/rollback gate; clean edit results merge into the parent working copy and any conflicts are returned with structured hunks.',
      parameters: obj(
        {
          prompt: { type: 'string', minLength: 1 },
          name: { type: 'string', minLength: 1 },
          mode: { type: 'string', enum: ['edit', 'readonly'] },
          baseRev: { type: 'string', minLength: 1 },
          merge: { type: 'boolean' },
          verify: { type: 'boolean' },
          verifyArgv: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          maxSteps: { type: 'integer', minimum: 1 },
          maxConcurrency: { type: 'integer', minimum: 1, maximum: 8 },
          model: { type: 'string', minLength: 1 },
          tasks: {
            type: 'array',
            minItems: 1,
            items: obj(
              {
                name: { type: 'string', minLength: 1 },
                prompt: { type: 'string', minLength: 1 },
                mode: { type: 'string', enum: ['edit', 'readonly'] },
                baseRev: { type: 'string', minLength: 1 },
                verify: { type: 'boolean' },
                verifyArgv: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
                maxSteps: { type: 'integer', minimum: 1 },
                model: { type: 'string', minLength: 1 },
              },
              ['prompt'],
            ),
          },
        },
        [],
      ),
      tier: 'process',
      mutates: true,
      executionMode: 'sequential',
      async execute(args, ctx) {
        if (!subagents?.run) {
          throw new ToolError(TOOL_CODES.EXECUTION_FAILED, 'subagents are unavailable in this runtime');
        }
        return subagents.run(args, ctx);
      },
      renderUi(result) {
        const workers = Array.isArray(result?.workers) ? result.workers : [];
        const passed = workers.filter((w) => w.ok).length;
        const conflicts = result?.hasConflicts ? ` · ${result.conflicts?.length ?? 0} conflict(s)` : '';
        if (workers.length === 0) return { summary: result?.ok ? 'task ok' : `task failed: ${result?.error?.code ?? 'error'}` };
        return { summary: `task: ${passed}/${workers.length} ok${result?.merged?.length ? ` · merged ${result.merged.length}` : ''}${conflicts}` };
      },
    },
    {
      name: 'todo_write',
      description:
        'Update the session task checklist (replaces the full list). Use for multi-step work so progress stays visible in the TUI and session log; mark items in_progress while working and completed when done. Pass an empty array to clear.',
      parameters: obj(
        {
          todos: {
            type: 'array',
            maxItems: MAX_TODO_ITEMS,
            items: obj(
              {
                id: { type: 'string', minLength: 1, maxLength: MAX_TODO_ID },
                content: { type: 'string', minLength: 1, maxLength: MAX_TODO_CONTENT },
                status: { type: 'string', enum: [...TODO_STATUSES] },
              },
              ['content', 'status'],
            ),
          },
        },
        ['todos'],
      ),
      tier: 'readonly',
      async execute(args, ctx) {
        let normalized;
        try {
          normalized = normalizeTodos(args.todos);
        } catch (err) {
          throw new ToolError(TOOL_CODES.INVALID_ARGS, err?.message ?? String(err));
        }
        ctx.session?.append('todo/update', {
          toolCallId: ctx.toolCallId ?? null,
          todos: normalized.todos,
          counts: normalized.counts,
        });
        return {
          ok: true,
          count: normalized.todos.length,
          counts: normalized.counts,
          todos: normalized.todos,
        };
      },
      renderUi(result) {
        return { summary: formatTodoSummary(result?.counts) };
      },
    },
  ];
}
