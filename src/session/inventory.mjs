// Session inventory: list, inspect and retention-prune session logs in a directory.
// Pure file operations over the same JSONL logs the runtime writes; nothing here starts a run.
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { validateReplay } from './derive.mjs';
import { DAY_MS, applyRetention } from './retention.mjs';

export class SessionInventoryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionInventoryError';
    this.code = 'SESSION_INVENTORY';
  }
}

function parseLines(text) {
  return text.split('\n').filter((line) => line.trim().length > 0);
}

function readEntries(path) {
  return parseLines(readFileSync(path, 'utf8')).map((line) => JSON.parse(line));
}

function firstUserPreview(events) {
  const input = events.find((e) => e.type === 'user/input' && typeof e.data?.text === 'string' && e.data.text.trim());
  if (!input) return '';
  const single = input.data.text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return single.length > 60 ? `${single.slice(0, 57)}...` : single;
}

function summarize(path, entries, stat) {
  const header = entries[0];
  if (header?.type !== 'header') throw new Error('first line is not a session header');
  const events = entries.slice(1);
  return {
    file: basename(path),
    path,
    sessionId: header.sessionId,
    createdAt: header.createdAt,
    model: header.model,
    workspaceRoot: header.workspaceRoot,
    pinned: Boolean(header.pinned),
    sealed: events.at(-1)?.type === 'session/seal',
    events: events.length,
    bytes: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    preview: firstUserPreview(events),
  };
}

/**
 * List sessions in `dir`, newest first. Unreadable or malformed files are reported with an `error`
 * instead of being skipped, so a corrupt log is visible.
 * Filters: olderThanDays (by header createdAt), workspaceRoot (exact match).
 */
export function listSessions(dir, { olderThanDays, workspaceRoot, now = Date.now() } = {}) {
  if (!existsSync(dir)) return [];
  const rows = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.jsonl'))) {
    const path = join(dir, name);
    try {
      rows.push(summarize(path, readEntries(path), statSync(path)));
    } catch (err) {
      rows.push({ file: name, path, error: err.message });
    }
  }
  const cutoff = olderThanDays === undefined ? undefined : now - olderThanDays * DAY_MS;
  return rows
    .filter((row) => {
      if (row.error) return true;
      if (workspaceRoot !== undefined && row.workspaceRoot !== workspaceRoot) return false;
      return cutoff === undefined || Date.parse(row.createdAt) < cutoff;
    })
    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
}

/** Resolve a session reference: an existing path, exact session id/file, or unique id prefix inside `dir`. */
export function resolveSessionPath(ref, dir) {
  if (!ref) throw new SessionInventoryError('missing session id or path');
  if (isAbsolute(ref) || ref.includes('/') || ref.includes('\\')) {
    if (!existsSync(ref)) throw new SessionInventoryError(`session not found: ${ref}`);
    return ref;
  }
  const candidates = [join(dir, ref), join(dir, `${ref}.jsonl`)];
  const hit = candidates.find((p) => existsSync(p));
  if (hit) return hit;
  if (existsSync(dir)) {
    const matches = readdirSync(dir)
      .filter((name) => name.endsWith('.jsonl') && name.startsWith(ref))
      .sort();
    if (matches.length === 1) return join(dir, matches[0]);
    if (matches.length > 1) {
      throw new SessionInventoryError(
        `ambiguous session prefix "${ref}" in ${dir} (${matches.length} matches: ${matches.slice(0, 5).map((m) => m.replace(/\.jsonl$/, '')).join(', ')})`,
      );
    }
  }
  throw new SessionInventoryError(`session not found in ${dir}: ${ref}`);
}

/** List readable sessions in `dir`, optionally scoped to a workspace root (path-normalized), newest first. */
export function listWorkspaceSessions(dir, { workspaceRoot, limit = 15 } = {}) {
  const targetWs = workspaceRoot ? resolve(workspaceRoot) : undefined;
  const matched = [];
  for (const row of listSessions(dir)) {
    if (row.error) continue;
    if (targetWs !== undefined && resolve(String(row.workspaceRoot ?? '')) !== targetWs) continue;
    matched.push(row);
    if (limit > 0 && matched.length >= limit) break;
  }
  return matched;
}

/** Find the most recent readable session in `dir`, optionally scoped to a workspace root. */
export function findLatestSession(dir, { workspaceRoot } = {}) {
  return listWorkspaceSessions(dir, { workspaceRoot, limit: 1 })[0] ?? null;
}

/** One session in detail: header summary, event-type counts, tool usage and replay validation. */
export function inspectSession(path) {
  const entries = readEntries(path);
  const summary = summarize(path, entries, statSync(path));
  const eventTypes = {};
  const tools = {};
  for (const entry of entries.slice(1)) {
    eventTypes[entry.type] = (eventTypes[entry.type] ?? 0) + 1;
    if (entry.type === 'tool/call') tools[entry.data?.name] = (tools[entry.data?.name] ?? 0) + 1;
  }
  const validation = validateReplay(entries);
  return {
    ...summary,
    eventTypes,
    tools,
    validation: { ok: validation.ok, checks: validation.checks.length, errors: validation.errors.map((e) => e.message) },
  };
}

// A pruned log keeps its structure but its bodies are gone, so fingerprint checks cannot pass by design.
const BODY_DEPENDENT = /fingerprint mismatch|snapshot mismatch|derived hash mismatch/;

/** Replay-validate every session in `dir`. Pruned sessions are checked for structure only. */
export function validateSessions(dir) {
  return listSessions(dir).map((row) => {
    if (row.error) return { file: row.file, ok: false, errors: [row.error] };
    const entries = readEntries(row.path);
    const scrubbed = Boolean(entries[0].retentionScrubbedAt);
    const report = validateReplay(entries);
    const errors = report.errors.map((e) => e.message).filter((m) => !(scrubbed && BODY_DEPENDENT.test(m)));
    return { file: row.file, ok: errors.length === 0, scrubbed, errors };
  });
}

function serialize(entries) {
  return entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

/**
 * Apply the retention policy to every session in `dir`.
 * Dry run by default (`apply: false`). Only sealed sessions are touched unless includeUnsealed is set,
 * because an unsealed log may still be appended to by a live run.
 * Retention is destructive by design: scrubbed bodies cannot be replay-verified afterwards, so the header
 * is stamped `retentionScrubbedAt` and `validateSessions` then checks structure only. A rewrite must keep
 * the same event sequence (seq and type); anything else is refused. Writes go to a temp file and are
 * renamed into place. Re-running with the same policy is a no-op.
 */
export function pruneSessions(dir, { policy, now = Date.now(), apply = false, includeUnsealed = false } = {}) {
  const results = [];
  for (const row of listSessions(dir)) {
    if (row.error) {
      results.push({ file: row.file, action: 'error', reason: row.error });
      continue;
    }
    if (!row.sealed && !includeUnsealed) {
      results.push({ file: row.file, action: 'skipped', reason: 'unsealed (may be in use); pass --include-unsealed' });
      continue;
    }
    const entries = readEntries(row.path);
    const { entries: scrubbed, summary } = applyRetention(entries, { now, policy });
    const eventsChanged = serialize(scrubbed.slice(1)) !== serialize(entries.slice(1));
    const pinChanged = Boolean(scrubbed[0].pinned) !== Boolean(entries[0].pinned);
    if (!eventsChanged && !pinChanged) {
      results.push({ file: row.file, action: 'unchanged' });
      continue;
    }
    const sameShape =
      scrubbed.length === entries.length && scrubbed.every((e, i) => e.type === entries[i].type && e.seq === entries[i].seq);
    if (!sameShape) {
      results.push({ file: row.file, action: 'error', reason: 'retention would change the event sequence; refusing' });
      continue;
    }
    const detail = {
      scrubbedStreams: summary.scrubbedStreams,
      scrubbedToolResults: summary.scrubbedToolResults,
      expiredSkeleton: summary.expiredSkeleton,
      pinExpired: summary.pinExpired,
    };
    if (!apply) {
      results.push({ file: row.file, action: 'would-scrub', ...detail });
      continue;
    }
    if (eventsChanged) scrubbed[0] = { ...scrubbed[0], retentionScrubbedAt: new Date(now).toISOString() };
    const tmp = `${row.path}.prune-${process.pid}.tmp`;
    writeFileSync(tmp, serialize(scrubbed), 'utf8');
    renameSync(tmp, row.path);
    results.push({ file: row.file, action: 'scrubbed', ...detail });
  }
  return results;
}
