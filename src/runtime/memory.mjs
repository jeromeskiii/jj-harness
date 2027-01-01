// Plain Markdown cross-session memory: global (~/.jjh/memory.md) + project (.jjh/memory.md).
// Zero schema, zero vector store — user-readable, user-editable, capped in bytes, injected once per session.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const DEFAULT_MEMORY_MAX_BYTES = 8192;
export const PROJECT_MEMORY_REL = '.jjh/memory.md';

export class MemoryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
    this.exit = 2;
  }
}

// UTF-8 safe byte-cap truncation: never splits a multi-byte character.
export function truncateUtf8Bytes(text, maxBytes) {
  const str = String(text ?? '');
  const totalBytes = Buffer.byteLength(str, 'utf8');
  const cap = Math.max(0, Math.floor(Number(maxBytes) || 0));
  if (totalBytes <= cap) {
    return { text: str, bytes: totalBytes, keptBytes: totalBytes, truncated: false };
  }
  let out = '';
  let used = 0;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > cap) break;
    out += ch;
    used += chBytes;
  }
  return { text: out, bytes: totalBytes, keptBytes: used, truncated: true };
}

export function formatMemoryContent(rawText, { maxBytes = DEFAULT_MEMORY_MAX_BYTES, redactor = null } = {}) {
  const cleaned = redactor ? redactor.redactString(String(rawText ?? '')) : String(rawText ?? '');
  if (!cleaned.trim()) return null;
  const { text, bytes, keptBytes, truncated } = truncateUtf8Bytes(cleaned, maxBytes);
  const content = truncated
    ? `${text}\n...[memory truncated at ${keptBytes} of ${bytes} bytes]`
    : text;
  return { content, bytes, keptBytes, truncated };
}

export function readMemoryFile(filePath, { maxBytes = DEFAULT_MEMORY_MAX_BYTES, redactor = null } = {}) {
  if (!filePath || !existsSync(filePath)) return null;
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  return formatMemoryContent(raw, { maxBytes, redactor });
}

export function resolveMemorySources(config) {
  if (!config || config.memory === null) return [];
  if (typeof config.memory === 'string' && config.memory !== 'default') {
    const abs = resolve(config.workspaceRoot, config.memory);
    const rel = relative(config.workspaceRoot, abs);
    const insideWorkspace = !isAbsolute(config.memory) && rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
    return [
      {
        scope: 'custom',
        path: abs,
        displayPath: config.memory,
        seamPath: insideWorkspace ? config.memory : null,
      },
    ];
  }
  const sources = [];
  if (config.globalMemoryPath) {
    sources.push({
      scope: 'global',
      path: config.globalMemoryPath,
      displayPath: config.globalMemoryDisplayPath ?? config.globalMemoryPath,
      seamPath: null,
    });
  }
  if (config.workspaceRoot) {
    sources.push({
      scope: 'project',
      path: join(config.workspaceRoot, '.jjh', 'memory.md'),
      displayPath: PROJECT_MEMORY_REL,
      seamPath: PROJECT_MEMORY_REL,
    });
  }
  return sources;
}

export function resolveWritableMemoryTarget(config, { global = false } = {}) {
  if (!config || config.memory === null) {
    throw new MemoryError('MEMORY_DISABLED', 'memory is disabled (--memory none or JJH_MEMORY=off)');
  }
  if (typeof config.memory === 'string' && config.memory !== 'default') {
    const abs = resolve(config.workspaceRoot, config.memory);
    return {
      scope: 'custom',
      path: abs,
      displayPath: config.memory,
      isProject: false,
    };
  }
  if (global) {
    if (!config.globalMemoryPath) {
      throw new MemoryError('MEMORY_DISABLED', 'global memory path is disabled (--config none)');
    }
    return {
      scope: 'global',
      path: config.globalMemoryPath,
      displayPath: config.globalMemoryDisplayPath ?? config.globalMemoryPath,
      isProject: false,
    };
  }
  return {
    scope: 'project',
    path: join(config.workspaceRoot, '.jjh', 'memory.md'),
    displayPath: PROJECT_MEMORY_REL,
    isProject: true,
  };
}

// Keep workspace .jjh/memory.md untracked in git/jj, matching spill's .jjh/.gitignore behavior.
export function ensureProjectMemoryGitignore(workspaceRoot) {
  if (!workspaceRoot) return;
  const dir = join(workspaceRoot, '.jjh');
  const ignorePath = join(dir, '.gitignore');
  mkdirSync(dir, { recursive: true });
  if (!existsSync(ignorePath)) {
    writeFileSync(ignorePath, '*\n', 'utf8');
    return;
  }
  const existing = readFileSync(ignorePath, 'utf8');
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes('*') || lines.includes('/*') || lines.includes('memory.md') || lines.includes('/memory.md')) {
    return;
  }
  const sep = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  writeFileSync(ignorePath, `${existing}${sep}memory.md\n`, 'utf8');
}

const BULLET_RE = /^\s*[-*]\s+(.*)$/;
const DATED_RE = /^\[(\d{4}-\d{2}-\d{2})\]\s*(.*)$/;

export function parseMemoryEntries(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/);
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const m = BULLET_RE.exec(lines[i]);
    if (!m) continue;
    const body = m[1].trim();
    if (!body) continue;
    const dm = DATED_RE.exec(body);
    const date = dm ? dm[1] : null;
    const text = dm ? dm[2].trim() : body;
    entries.push({
      index: entries.length + 1,
      lineNumber: i + 1,
      raw: lines[i],
      date,
      text,
    });
  }
  return entries;
}

function toIsoDate(now) {
  const raw = typeof now === 'function' ? now() : now;
  const d = raw instanceof Date ? raw : raw ? new Date(raw) : new Date();
  if (Number.isNaN(d.getTime())) throw new MemoryError('INVALID_TIME', `invalid timestamp: ${raw}`);
  return d.toISOString().slice(0, 10);
}

export function appendMemoryFact(
  filePath,
  fact,
  { now = () => new Date(), isProject = false, workspaceRoot = null, redactor = null } = {},
) {
  const normalized = String(fact ?? '').replace(/\r?\n+/g, ' ').trim();
  if (!normalized) {
    throw new MemoryError('MEMORY_EMPTY_FACT', 'memory fact must be non-empty');
  }
  const safeFact = redactor ? redactor.redactString(normalized) : normalized;
  const date = toIsoDate(now);
  const line = `- [${date}] ${safeFact}`;
  mkdirSync(dirname(filePath), { recursive: true });
  if (isProject && workspaceRoot) ensureProjectMemoryGitignore(workspaceRoot);

  let next;
  if (!existsSync(filePath)) {
    next = `# Memory\n\n${line}\n`;
  } else {
    const current = readFileSync(filePath, 'utf8');
    if (!current.trim()) {
      next = `# Memory\n\n${line}\n`;
    } else {
      const sep = current.endsWith('\n') ? '' : '\n';
      next = `${current}${sep}${line}\n`;
    }
  }
  writeFileSync(filePath, next, 'utf8');
  const entries = parseMemoryEntries(next);
  return {
    path: filePath,
    date,
    fact: safeFact,
    line,
    bytes: Buffer.byteLength(next, 'utf8'),
    totalEntries: entries.length,
  };
}

export function listMemorySources(config, { scope = 'all' } = {}) {
  const maxBytes = config.memoryMaxBytes ?? DEFAULT_MEMORY_MAX_BYTES;
  const sources = resolveMemorySources(config).filter((s) => {
    if (scope === 'all' || s.scope === 'custom') return true;
    return s.scope === scope;
  });
  return sources.map((source) => {
    const exists = existsSync(source.path);
    const raw = exists ? readFileSync(source.path, 'utf8') : '';
    const bytes = Buffer.byteLength(raw, 'utf8');
    const entries = exists ? parseMemoryEntries(raw) : [];
    return {
      scope: source.scope,
      path: source.path,
      displayPath: source.displayPath,
      exists,
      bytes,
      maxBytes,
      truncated: bytes > maxBytes,
      entries,
    };
  });
}

export function pruneMemoryFile(
  filePath,
  { keep, olderThanDays, match, index, clear = false, now = () => new Date(), apply = false } = {},
) {
  const hasSelector =
    clear ||
    keep !== undefined ||
    olderThanDays !== undefined ||
    match !== undefined ||
    index !== undefined;
  if (!hasSelector) {
    throw new MemoryError(
      'MEMORY_PRUNE_SELECTOR_REQUIRED',
      'memory prune requires at least one selector: --older-than <days>, --keep <n>, --match <text>, --index <n>, or --clear',
    );
  }
  if (keep !== undefined && (!Number.isInteger(keep) || keep < 0)) {
    throw new MemoryError('INVALID_KEEP', `--keep must be a non-negative integer, got ${keep}`);
  }
  if (olderThanDays !== undefined && (!Number.isFinite(olderThanDays) || olderThanDays < 0)) {
    throw new MemoryError('INVALID_OLDER_THAN', `--older-than must be a non-negative number of days, got ${olderThanDays}`);
  }
  if (index !== undefined && (!Number.isInteger(index) || index < 1)) {
    throw new MemoryError('INVALID_INDEX', `--index must be a positive 1-based integer, got ${index}`);
  }
  if (!existsSync(filePath)) {
    return {
      path: filePath,
      exists: false,
      dryRun: !apply,
      beforeCount: 0,
      afterCount: 0,
      removedCount: 0,
      removed: [],
      kept: [],
    };
  }

  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const entries = parseMemoryEntries(raw);
  const entryByLine = new Map(entries.map((e) => [e.lineNumber - 1, e]));
  const removeIndices = new Set();

  const nowDate = typeof now === 'function' ? now() : new Date(now);
  if (Number.isNaN(nowDate.getTime())) throw new MemoryError('INVALID_TIME', `invalid timestamp: ${now}`);
  const cutoffMs = olderThanDays !== undefined ? nowDate.getTime() - olderThanDays * 86_400_000 : null;
  const matchNeedle = match !== undefined ? String(match).toLowerCase() : null;

  for (const entry of entries) {
    if (clear) {
      removeIndices.add(entry.index);
      continue;
    }
    if (index !== undefined && entry.index === index) {
      removeIndices.add(entry.index);
      continue;
    }
    if (matchNeedle !== null && entry.raw.toLowerCase().includes(matchNeedle)) {
      removeIndices.add(entry.index);
      continue;
    }
    if (cutoffMs !== null && entry.date) {
      const ts = Date.parse(`${entry.date}T00:00:00.000Z`);
      if (Number.isFinite(ts) && ts < cutoffMs) {
        removeIndices.add(entry.index);
      }
    }
  }

  if (keep !== undefined) {
    const survivors = entries.filter((e) => !removeIndices.has(e.index));
    const dropCount = Math.max(0, survivors.length - keep);
    for (let i = 0; i < dropCount; i++) {
      removeIndices.add(survivors[i].index);
    }
  }

  const removed = entries.filter((e) => removeIndices.has(e.index));
  const kept = entries.filter((e) => !removeIndices.has(e.index));

  if (apply && removed.length > 0) {
    const keptLines = [];
    for (let i = 0; i < lines.length; i++) {
      const entry = entryByLine.get(i);
      if (entry && removeIndices.has(entry.index)) continue;
      keptLines.push(lines[i]);
    }
    while (keptLines.length > 0 && keptLines[keptLines.length - 1] === '') keptLines.pop();
    const next = keptLines.length > 0 ? `${keptLines.join('\n')}\n` : '';
    writeFileSync(filePath, next, 'utf8');
  }

  return {
    path: filePath,
    exists: true,
    dryRun: !apply,
    beforeCount: entries.length,
    afterCount: kept.length,
    removedCount: removed.length,
    removed,
    kept,
  };
}
