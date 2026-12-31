// Shared `/land` slash-command workflow for `jjh tui` and `jjh chat`:
// describes dirty edits, checkpoints `@` into a fresh change, prints the bookmark/stack plan,
// and pushes only after explicit per-call confirmation (never bypassed).
import {
  bookmarkArgv,
  classifyPushError,
  describeArgv,
  gitPushArgv,
  jjBase,
  readConflicts,
  validateBookmarkName,
  validateRemoteName,
} from '../tools/jj.mjs';

function tokenizeArgs(raw) {
  const input = String(raw ?? '').trim();
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i++;
    if (i >= input.length) break;
    let tok = '';
    let quote = null;
    while (i < input.length) {
      const ch = input[i];
      if (quote) {
        if (ch === '\\' && quote === '"' && i + 1 < input.length) {
          tok += input[i + 1];
          i += 2;
        } else if (ch === quote) {
          quote = null;
          i++;
        } else {
          tok += ch;
          i++;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
      } else if (/\s/.test(ch)) {
        break;
      } else {
        tok += ch;
        i++;
      }
    }
    if (quote) return { ok: false, error: `unterminated ${quote} quote in /land arguments` };
    tokens.push(tok);
  }
  return { ok: true, tokens };
}

export function parseLandArgs(raw = '') {
  const tokRes = tokenizeArgs(raw);
  if (!tokRes.ok) return tokRes;
  const tokens = tokRes.tokens;
  let bookmark = null;
  let remote = null;
  let message = null;
  let dryRun = false;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--dry-run' || t === '-n') {
      dryRun = true;
    } else if (t === '--remote' || t.startsWith('--remote=')) {
      const val = t.startsWith('--remote=') ? t.slice('--remote='.length) : tokens[++i];
      if (!val) return { ok: false, error: '/land --remote requires a remote name' };
      remote = val;
    } else if (t === '--bookmark' || t === '-b' || t.startsWith('--bookmark=')) {
      const val = t.startsWith('--bookmark=') ? t.slice('--bookmark='.length) : tokens[++i];
      if (!val) return { ok: false, error: '/land --bookmark requires a bookmark name' };
      bookmark = val;
    } else if (t === '--message' || t === '-m' || t.startsWith('--message=')) {
      const val = t.startsWith('--message=') ? t.slice('--message='.length) : tokens[++i];
      if (!val) return { ok: false, error: '/land --message requires a commit message' };
      message = val;
    } else if (t.startsWith('-')) {
      return { ok: false, error: `unknown /land option "${t}" (usage: /land [bookmark] [--remote <name>] [-m <message>] [--dry-run])` };
    } else if (!bookmark) {
      bookmark = t;
    } else {
      return { ok: false, error: `unexpected /land argument "${t}" (usage: /land [bookmark] [--remote <name>] [-m <message>] [--dry-run])` };
    }
  }

  if (bookmark !== null) {
    const err = validateBookmarkName(bookmark);
    if (err) return { ok: false, error: `invalid bookmark "${bookmark}": ${err}` };
  }
  if (remote !== null) {
    const err = validateRemoteName(remote);
    if (err) return { ok: false, error: `invalid remote "${remote}": ${err}` };
  }
  return { ok: true, bookmark, remote, message, dryRun };
}

function defaultLandDescription(session, bookmark) {
  const lastUser = session?.lastOfType?.('user/input')?.data?.text;
  if (typeof lastUser === 'string') {
    const first = lastUser.replace(/\s+/g, ' ').trim();
    if (first) return first.length > 72 ? `${first.slice(0, 69)}...` : first;
  }
  return bookmark ? `land: ${bookmark}` : 'land: workspace changes';
}

export async function runLand({ runtime, rawArgs = '', confirm, emit = () => {}, signal } = {}) {
  const parsed = parseLandArgs(rawArgs);
  if (!parsed.ok) {
    emit('error', parsed.error);
    return { ok: false, error: parsed.error };
  }
  if (!runtime?.process?.exec) {
    const msg = '/land: process seam unavailable';
    emit('error', msg);
    return { ok: false, error: msg };
  }

  const ctx = { config: runtime.config, process: runtime.process, signal };
  const base = jjBase(ctx);
  const runJj = (args) => runtime.process.exec({ argv: [...base, ...args], cwd: '.', signal });

  // 1. Inspect working copy `@`.
  const wcRes = await runJj([
    'log',
    '--no-graph',
    '-r=@',
    '-T',
    'change_id.short() ++ "\\t" ++ empty ++ "\\t" ++ description.first_line() ++ "\\n"',
  ]);
  if (wcRes.exitCode !== 0) {
    const detail = (wcRes.stderr || wcRes.stdout || `exit ${wcRes.exitCode}`).trim();
    emit('error', `/land failed: ${detail}`);
    return { ok: false, error: detail };
  }
  const [wcChangeId = '', wcEmptyStr = 'true', ...wcDescParts] = wcRes.stdout.trim().split('\t');
  const wcEmpty = wcEmptyStr === 'true';
  const wcDescription = wcDescParts.join('\t').trim();

  // 2. Refuse to land with unresolved conflicts.
  const conflictState = await readConflicts(ctx);
  if (conflictState.hasConflicts === null) {
    const msg = `/land failed: ${conflictState.conflictCheckError || 'conflict check failed'}`;
    emit('error', msg);
    return { ok: false, error: msg };
  }
  if (conflictState.hasConflicts) {
    const paths = conflictState.conflicts.map((c) => c.path).join(', ');
    const revs = conflictState.conflictedRevisions.map((r) => r.changeId).join(', ');
    const msg = `cannot land while conflicts exist (${paths || revs}); resolve conflicts first`;
    emit('error', msg);
    return { ok: false, error: msg, conflicts: conflictState };
  }

  // 3. Describe dirty edits and checkpoint `@` into a fresh change.
  let described = false;
  let checkpointed = false;
  if (!wcEmpty) {
    const message = parsed.message ?? (wcDescription || defaultLandDescription(runtime.session, parsed.bookmark));
    if (parsed.message || !wcDescription) {
      const descRes = await runtime.process.exec({
        argv: describeArgv({ message }, ctx),
        cwd: '.',
        signal,
      });
      if (descRes.exitCode !== 0) {
        const detail = (descRes.stderr || descRes.stdout || `exit ${descRes.exitCode}`).trim();
        emit('error', `/land describe failed: ${detail}`);
        return { ok: false, error: detail };
      }
      described = true;
      emit('info', `described @ (${wcChangeId}): ${message}`);
    }
    const cpRes = await runJj(['new']);
    if (cpRes.exitCode !== 0) {
      const detail = (cpRes.stderr || cpRes.stdout || `exit ${cpRes.exitCode}`).trim();
      emit('error', `/land checkpoint failed: ${detail}`);
      return { ok: false, error: detail };
    }
    checkpointed = true;
    emit('info', `checkpointed ${wcChangeId} -> fresh working copy`);
  } else if (parsed.message) {
    // Working copy is already empty: allow updating @-'s description if user explicitly passed -m.
    const descRes = await runtime.process.exec({
      argv: describeArgv({ message: parsed.message, revset: '@-' }, ctx),
      cwd: '.',
      signal,
    });
    if (descRes.exitCode !== 0) {
      const detail = (descRes.stderr || descRes.stdout || `exit ${descRes.exitCode}`).trim();
      emit('error', `/land describe @- failed: ${detail}`);
      return { ok: false, error: detail };
    }
    described = true;
    emit('info', `described @-: ${parsed.message}`);
  }

  // 4. Verify target commit `@-` is non-root and gather mutable stack + bookmarks.
  const targetRes = await runJj([
    'log',
    '--no-graph',
    '-r=@- & ~root()',
    '-T',
    'change_id.short() ++ "\\t" ++ description.first_line() ++ "\\n"',
  ]);
  if (targetRes.exitCode !== 0 || !targetRes.stdout.trim()) {
    const msg = 'nothing to land (no non-root commit at @-)';
    emit('error', msg);
    return { ok: false, error: msg, described, checkpointed };
  }

  const stackRes = await runJj([
    'log',
    '--no-graph',
    '-n',
    '10',
    '-r=mutable() & ::@-',
    '-T',
    'change_id.short() ++ "  " ++ if(bookmarks, "[" ++ bookmarks ++ "] ", "") ++ if(description, description.first_line(), "(no description)") ++ "\\n"',
  ]);
  const stackLines = stackRes.exitCode === 0 ? stackRes.stdout.trim().split(/\r?\n/).filter(Boolean) : [];

  const readBookmarksAt = async (rev) => {
    const res = await runJj(['bookmark', 'list', `-r=${rev}`, '-T', 'name ++ "\\n"']);
    if (res.exitCode !== 0) return [];
    return [...new Set(res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];
  };

  let bookmarks = [];
  let needsBookmarkSet = false;
  if (parsed.bookmark) {
    bookmarks = [parsed.bookmark];
    needsBookmarkSet = true;
  } else {
    bookmarks = await readBookmarksAt('@-');
    if (bookmarks.length === 0) {
      bookmarks = await readBookmarksAt('mutable() & ::@-');
    }
  }

  if (bookmarks.length === 0) {
    if (stackLines.length) {
      emit('info', 'land stack (no bookmark attached yet):');
      emit('code', stackLines.join('\n'));
    }
    emit('info', 'no bookmark points to the stack; run /land <bookmark> [--remote <remote>] to set a bookmark and push');
    return { ok: true, needsBookmark: true, described, checkpointed, stack: stackLines };
  }

  const bmArgv = needsBookmarkSet
    ? bookmarkArgv({ action: 'set', name: parsed.bookmark, revset: '@-' }, ctx)
    : null;
  const pushArgv = gitPushArgv(
    {
      ...(parsed.remote ? { remote: parsed.remote } : {}),
      bookmarks,
    },
    ctx,
  );

  // 5. Print the bookmark / stack plan.
  const planLines = [];
  if (stackLines.length) {
    planLines.push('stack:');
    for (const line of stackLines) planLines.push(`  ${line}`);
  }
  if (bmArgv) planLines.push(`bookmark: $ ${bmArgv.join(' ')}`);
  planLines.push(`push:     $ ${pushArgv.join(' ')}`);
  emit('info', `land plan (${bookmarks.join(', ')}${parsed.remote ? ` -> ${parsed.remote}` : ''}):`);
  emit('code', planLines.join('\n'));

  if (parsed.dryRun) {
    if (!needsBookmarkSet) {
      const dryArgv = gitPushArgv(
        {
          ...(parsed.remote ? { remote: parsed.remote } : {}),
          bookmarks,
          dryRun: true,
        },
        ctx,
      );
      const dryRes = await runtime.process.exec({ argv: dryArgv, cwd: '.', signal });
      const dryOut = [dryRes.stdout, dryRes.stderr].filter(Boolean).join('\n').trim();
      if (dryOut) emit('code', dryOut);
    }
    emit('info', 'land dry-run complete (no bookmark moved, nothing pushed)');
    return { ok: true, dryRun: true, described, checkpointed, bookmarks, bookmarkArgv: bmArgv, pushArgv, stack: stackLines };
  }

  // 6. Explicit confirmation before moving bookmark / pushing to remote (never auto-approved).
  const previewLines = [];
  if (bmArgv) previewLines.push({ kind: 'cmd', text: bmArgv.join(' ') });
  for (const line of stackLines.slice(0, 3)) previewLines.push({ kind: 'meta', text: line });

  const choice = typeof confirm === 'function'
    ? await confirm({
        tier: 'process',
        tool: 'jj_git_push',
        remoteMutating: true,
        argv: pushArgv,
        args: {
          ...(parsed.remote ? { remote: parsed.remote } : {}),
          bookmarks,
        },
        previewLines,
      })
    : 'deny';
  const decision = typeof choice === 'string' ? choice : choice?.decision ?? 'deny';
  if (decision !== 'allow_once' && decision !== 'allow') {
    emit('info', 'land cancelled (local checkpoint preserved; nothing pushed)');
    return { ok: true, cancelled: true, described, checkpointed, bookmarks, bookmarkArgv: bmArgv, pushArgv, stack: stackLines };
  }

  // 7. Apply bookmark move (if requested) and push.
  if (bmArgv) {
    const bmRes = await runtime.process.exec({ argv: bmArgv, cwd: '.', signal });
    if (bmRes.exitCode !== 0) {
      const detail = (bmRes.stderr || bmRes.stdout || `exit ${bmRes.exitCode}`).trim();
      emit('error', `/land bookmark set failed: ${detail}`);
      return { ok: false, step: 'bookmark', error: detail, described, checkpointed, bookmarks, bookmarkArgv: bmArgv, pushArgv };
    }
    emit('info', `bookmark set: ${parsed.bookmark} -> @-`);
  }

  const pushRes = await runtime.process.exec({ argv: pushArgv, cwd: '.', signal });
  const pushOut = [pushRes.stdout, pushRes.stderr].filter(Boolean).join('\n').trim();
  if (pushRes.exitCode !== 0) {
    const pushError = classifyPushError(pushRes.stderr, pushRes.stdout);
    emit('error', `/land push failed [${pushError.category}]: ${pushError.hint}`);
    if (pushOut) emit('code', pushOut);
    return {
      ok: false,
      step: 'push',
      error: pushError.hint,
      pushError,
      described,
      checkpointed,
      bookmarks,
      bookmarkArgv: bmArgv,
      pushArgv,
    };
  }

  emit('info', `landed ${bookmarks.join(', ')}${parsed.remote ? ` -> ${parsed.remote}` : ''}`);
  if (pushOut) emit('code', pushOut);
  return {
    ok: true,
    landed: true,
    described,
    checkpointed,
    bookmarks,
    remote: parsed.remote ?? null,
    bookmarkArgv: bmArgv,
    pushArgv,
    stack: stackLines,
  };
}
