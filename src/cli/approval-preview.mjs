// Pure preview lines for an approval request (no ANSI): the TUI colors by `kind`, the REPL prints
// plain prefixed lines. Keeps approval decisions informed instead of blind.

function splitLines(text) {
  const parts = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  // A trailing newline is the normal end of a file, not an extra blank line in the preview.
  if (parts.length > 1 && parts.at(-1) === '') parts.pop();
  return parts;
}

function capPreview(lines, maxLines) {
  if (lines.length <= maxLines) return lines;
  const limit = Math.max(1, maxLines - 1);
  const kept = lines.slice(0, limit);
  kept.push({ kind: 'meta', text: `… +${lines.length - limit} more line${lines.length - limit === 1 ? '' : 's'}` });
  return kept;
}

// Returns [{ kind: 'add'|'del'|'cmd'|'meta', text }] for a permission request object.
export function approvalPreview(req, { maxLines = 6 } = {}) {
  if (!req) return [];
  const cap = Math.max(1, Math.floor(maxLines));
  if (req.tier === 'write' || req.tool === 'fs_write' || req.tool === 'fs_edit') {
    const args = req.args ?? {};
    const hasEdit = Object.hasOwn(args, 'oldText') || Object.hasOwn(args, 'newText');
    if (hasEdit) {
      const del = splitLines(args.oldText).map((text) => ({ kind: 'del', text }));
      const add = splitLines(args.newText).map((text) => ({ kind: 'add', text }));
      if (del.length + add.length === 0) return [];
      if (del.length + add.length <= cap) return [...del, ...add];
      const budget = Math.max(1, cap - 1); // reserve one row for the "+N more" marker
      const delShown = Math.min(del.length, del.length && add.length ? Math.max(1, Math.ceil(budget / 2)) : budget);
      const addShown = Math.min(add.length, Math.max(0, budget - delShown));
      const out = [...del.slice(0, delShown), ...add.slice(0, addShown)];
      const omitted = del.length + add.length - out.length;
      if (omitted > 0) out.push({ kind: 'meta', text: `… +${omitted} more line${omitted === 1 ? '' : 's'}` });
      return out;
    }
    if (typeof args.content === 'string') {
      const add = splitLines(args.content).map((text) => ({ kind: 'add', text }));
      return capPreview(add, cap);
    }
    return [];
  }
  if (req.tier === 'process' || req.tier === 'network') {
    const args = req.args ?? {};
    if (req.tool === 'task') {
      const items = Array.isArray(args.tasks) && args.tasks.length > 0 ? args.tasks : args.prompt ? [args] : [];
      const lines = items.map((item, idx) => {
        const mode = item.mode ?? args.mode ?? 'edit';
        const name = item.name || `worker-${idx + 1}`;
        const summary = String(item.prompt ?? '').replace(/\s+/g, ' ').trim();
        const check = item.verifyArgv ?? args.verifyArgv;
        const suffix = Array.isArray(check) ? ` (check: ${check.join(' ')})` : '';
        return { kind: 'cmd', text: `[${mode}] ${name}: ${summary}${suffix}` };
      });
      if (args.merge === false) lines.push({ kind: 'meta', text: 'merge: false (keep worker commits unmerged)' });
      return capPreview(lines, cap);
    }
    const argv = req.argv ?? args.argv;
    const out = [];
    if (req.remoteMutating || req.tool === 'jj_git_push') {
      out.push({
        kind: args.dryRun ? 'meta' : 'del',
        text: args.dryRun
          ? 'remote push dry-run (explicit confirmation required)'
          : 'REMOTE MUTATION: pushes to remote git repository (never auto-approved)',
      });
    }
    if (Array.isArray(argv) && argv.length) {
      out.push({ kind: 'cmd', text: argv.map((part) => String(part)).join(' ') });
    }
    if (req.tool === 'jj_bookmark') {
      const target = args.action === 'delete' ? 'delete' : `${args.action ?? 'set'} -> ${args.revset ?? '@'}`;
      if (args.name) out.push({ kind: 'meta', text: `bookmark: ${args.name} (${target})` });
    } else if (req.tool === 'jj_squash') {
      out.push({ kind: 'meta', text: `fold: ${args.from ?? '@'} -> ${args.into ?? '@-'}` });
      if (Array.isArray(args.paths) && args.paths.length > 0) {
        out.push({ kind: 'meta', text: `paths: ${args.paths.join(', ')}` });
      }
      if (args.message !== undefined) {
        out.push({ kind: 'meta', text: `message: ${String(args.message).replace(/\s+/g, ' ').trim()}` });
      } else if (args.useDestinationMessage) {
        out.push({ kind: 'meta', text: 'description: keep destination message (-u)' });
      }
      if (args.keepEmptied) out.push({ kind: 'meta', text: 'keep-emptied: true' });
    } else if (req.tool === 'jj_rebase') {
      const what = args.source
        ? `source ${args.source} (+descendants)`
        : args.branch
          ? `branch ${args.branch}`
          : args.revisions
            ? `revisions ${args.revisions}`
            : 'branch @';
      if (args.destination) out.push({ kind: 'meta', text: `rebase: ${what} onto ${args.destination}` });
    } else if (req.tool === 'jj_git_push') {
      const bits = [];
      if (args.remote) bits.push(`remote=${args.remote}`);
      if (Array.isArray(args.bookmarks) && args.bookmarks.length) bits.push(`bookmarks=${args.bookmarks.join(',')}`);
      if (args.change) bits.push(`change=${args.change}`);
      if (args.tracked) bits.push('tracked');
      if (args.deleted) bits.push('deleted');
      if (bits.length) out.push({ kind: 'meta', text: bits.join(' · ') });
    }
    if (Array.isArray(req.previewLines)) {
      for (const line of req.previewLines) {
        if (line && typeof line.text === 'string') out.push({ kind: line.kind ?? 'meta', text: line.text });
      }
    }
    if (typeof args.cwd === 'string' && args.cwd && args.cwd !== '.') {
      out.push({ kind: 'meta', text: `cwd: ${args.cwd}` });
    }
    if (Number.isFinite(args.timeoutMs)) {
      out.push({ kind: 'meta', text: `timeout: ${args.timeoutMs}ms` });
    }
    if (out.length === 0 && Object.keys(args).length > 0) {
      const formatted = splitLines(JSON.stringify(args, null, 2)).map((text) => ({ kind: 'meta', text }));
      return capPreview(formatted, cap);
    }
    return capPreview(out, cap);
  }
  return [];
}
