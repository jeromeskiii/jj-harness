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
        return { kind: 'cmd', text: `[${mode}] ${name}: ${summary}` };
      });
      if (args.merge === false) lines.push({ kind: 'meta', text: 'merge: false (keep worker commits unmerged)' });
      return capPreview(lines, cap);
    }
    const argv = req.argv ?? args.argv;
    const out = [];
    if (Array.isArray(argv) && argv.length) {
      out.push({ kind: 'cmd', text: argv.map((part) => String(part)).join(' ') });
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
    return out.slice(0, cap);
  }
  return [];
}
