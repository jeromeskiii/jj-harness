// Custom slash command loader & template expander for `.jjh/commands/*.md` and `~/.jjh/commands/*.md`.
// Zero dependencies, confined to the command directories (rejects symlink escapes and oversized files).
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const BUILTIN_COMMAND_NAMES = new Set([
  'help',
  'todos',
  'status',
  'diff',
  'undo',
  'land',
  'model',
  'compact',
  'expand',
  'tools',
  'mcp',
  'session',
  'clear',
  'exit',
  'quit',
  'q',
  'commands',
]);

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const DEFAULT_MAX_BYTES = 64 * 1024;
const DEFAULT_MAX_COMMANDS = 100;

function parseFrontmatter(raw) {
  const lines = String(raw ?? '').replace(/\r\n?/g, '\n').split('\n');
  let description = '';
  let argumentHint = '';
  let bodyStart = 0;

  if (lines[0]?.trim() === '---') {
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === '---') {
        bodyStart = i + 1;
        break;
      }
      const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (!m) continue;
      let val = m[2].trim();
      if (/^[>|][+-]?$/.test(val)) {
        const parts = [];
        let j = i + 1;
        while (j < lines.length && (lines[j].trim() === '' || /^\s/.test(lines[j]))) {
          if (lines[j].trim() !== '') parts.push(lines[j].trim());
          j++;
        }
        val = parts.join(' ');
        i = j - 1;
      } else {
        val = val.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
      }
      const key = m[1].toLowerCase();
      if (key === 'description' && !description) description = val;
      if ((key === 'argument-hint' || key === 'argumenthint') && !argumentHint) argumentHint = val;
    }
  }

  const body = lines.slice(bodyStart).join('\n').trim();
  if (!description) {
    const firstLine = (body.split('\n').find((l) => l.trim()) ?? '').replace(/^#+\s*/, '').trim();
    description = firstLine.length > 96 ? `${firstLine.slice(0, 93)}...` : firstLine;
  }
  return { description, argumentHint, body };
}

function insideRoot(rootReal, candidateReal) {
  const rel = relative(rootReal, candidateReal);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep) && !/^([A-Za-z]:)?[\\/]/.test(rel);
}

function scanCommandDir(dir, source, { maxBytes, maxCommands, map }) {
  if (!dir || !existsSync(dir)) return;
  let rootReal;
  try {
    rootReal = realpathSync(dir);
  } catch {
    return;
  }

  const collect = (subDir, prefix) => {
    let entries;
    try {
      entries = readdirSync(subDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (map.size >= maxCommands) return;
      if (entry.name.startsWith('.')) continue;
      const fullPath = join(subDir, entry.name);
      let real;
      try {
        real = realpathSync(fullPath);
      } catch {
        continue;
      }
      if (!insideRoot(rootReal, real)) continue;

      let st;
      try {
        st = statSync(real);
      } catch {
        continue;
      }

      if (st.isDirectory()) {
        // Support 1-level namespaces: `.jjh/commands/git/sync.md` -> `/git:sync`
        if (!prefix && SAFE_SEGMENT_RE.test(entry.name)) {
          collect(real, entry.name);
        }
        continue;
      }
      if (!st.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
      if (st.size === 0 || st.size > maxBytes) continue;

      const stem = entry.name.slice(0, -3);
      if (!SAFE_SEGMENT_RE.test(stem)) continue;
      const id = (prefix ? `${prefix}:${stem}` : stem).toLowerCase();
      if (BUILTIN_COMMAND_NAMES.has(id)) continue;

      let raw;
      try {
        raw = readFileSync(real, 'utf8');
      } catch {
        continue;
      }
      const { description, argumentHint, body } = parseFrontmatter(raw);
      if (!body) continue;

      map.set(id, {
        id,
        name: `/${id}`,
        description: description || `custom command (${source})`,
        argumentHint,
        body,
        source,
        path: fullPath,
        relPath: relative(rootReal, real).split(sep).join('/'),
      });
    }
  };

  collect(rootReal, '');
}

/**
 * Load custom markdown slash commands from global `~/.jjh/commands/` and project `<workspace>/.jjh/commands/`.
 * Project commands override global commands with the same name; built-in command names are reserved.
 */
export function loadCustomCommands({
  workspaceRoot,
  userCommandsDir = null,
  maxBytes = DEFAULT_MAX_BYTES,
  maxCommands = DEFAULT_MAX_COMMANDS,
} = {}) {
  const map = new Map();
  if (userCommandsDir) {
    scanCommandDir(userCommandsDir, 'global', { maxBytes, maxCommands, map });
  }
  if (workspaceRoot) {
    scanCommandDir(join(workspaceRoot, '.jjh', 'commands'), 'project', { maxBytes, maxCommands, map });
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function tokenizePositionalArgs(raw) {
  const input = String(raw ?? '').trim();
  const out = [];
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
    out.push(tok);
  }
  return out;
}

/**
 * Expand a custom markdown command template with `$ARGUMENTS` and positional `$1`..`$9`.
 * If the template has no placeholders and `rawArgs` is non-empty, appends them cleanly.
 */
export function expandCustomCommand(command, rawArgs = '') {
  const trimmed = String(rawArgs ?? '').trim();
  const positional = tokenizePositionalArgs(trimmed);
  let usedPlaceholder = false;
  let expanded = String(command?.body ?? '').replace(/\$ARGUMENTS|\$([1-9])\b/g, (match, digit) => {
    usedPlaceholder = true;
    if (match === '$ARGUMENTS') return trimmed;
    const idx = Number(digit) - 1;
    return positional[idx] ?? '';
  });
  if (!usedPlaceholder && trimmed) {
    expanded = `${expanded}\n\nUser arguments:\n${trimmed}`;
  }
  return expanded.trim();
}

/** Match a slash-prefixed user input (`"/review src/a.mjs"`) against loaded custom commands. */
export function resolveCustomCommand(rawText, commands = []) {
  const text = String(rawText ?? '').trim();
  if (!text.startsWith('/') || !Array.isArray(commands) || commands.length === 0) return null;
  const m = /^\/([A-Za-z0-9][A-Za-z0-9_.:-]*)(?:\s+([\s\S]*))?$/.exec(text);
  if (!m) return null;
  const id = m[1].toLowerCase();
  const cmd = commands.find((c) => c.id === id);
  if (!cmd) return null;
  const rawArgs = (m[2] ?? '').trim();
  return {
    command: cmd,
    rawArgs,
    prompt: expandCustomCommand(cmd, rawArgs),
  };
}
