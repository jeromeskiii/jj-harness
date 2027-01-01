// Minimal TOML subset for theme files: [tables], [dotted.tables], "strings", integers, booleans,
// flat { inline = "tables" } and # comments. No dependency; errors carry file:line.

export class TomlError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TomlError';
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Cut a trailing comment without touching a '#' inside a quoted string.
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function splitTopLevel(text, sep) {
  const parts = [];
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === sep) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

const ESCAPES = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' };

function parseScalar(raw, where) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^[+-]?\d+$/.test(raw)) return Number(raw);
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    const body = raw.slice(1, -1);
    let out = '';
    for (let i = 0; i < body.length; i++) {
      if (body[i] !== '\\') {
        if (body[i] === '"') throw new TomlError(`${where}: unescaped quote in string`);
        out += body[i];
        continue;
      }
      const esc = ESCAPES[body[++i]];
      if (esc === undefined) throw new TomlError(`${where}: unsupported escape \\${body[i]}`);
      out += esc;
    }
    return out;
  }
  throw new TomlError(`${where}: cannot parse value ${raw}`);
}

function parseValue(raw, where) {
  if (raw.startsWith('{')) {
    if (!raw.endsWith('}')) throw new TomlError(`${where}: unterminated inline table`);
    const table = {};
    const inner = raw.slice(1, -1).trim();
    if (!inner) return table;
    for (const part of splitTopLevel(inner, ',')) {
      const kv = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$/.exec(part);
      if (!kv) throw new TomlError(`${where}: bad inline table entry "${part.trim()}"`);
      if (kv[1] in table) throw new TomlError(`${where}: duplicate key ${kv[1]}`);
      table[kv[1]] = parseScalar(kv[2], where);
    }
    return table;
  }
  return parseScalar(raw, where);
}

export function parseToml(text, source = 'toml') {
  const root = {};
  let current = root;
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const where = `${source}:${i + 1}`;
    const line = stripComment(lines[i]).trim();
    if (!line) continue;
    const header = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line);
    if (header) {
      current = root;
      for (const key of header[1].split('.')) {
        if (current[key] === undefined) current[key] = {};
        else if (!isObject(current[key])) throw new TomlError(`${where}: ${key} is not a table`);
        current = current[key];
      }
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) throw new TomlError(`${where}: cannot parse line`);
    if (kv[1] in current) throw new TomlError(`${where}: duplicate key ${kv[1]}`);
    current[kv[1]] = parseValue(kv[2].trim(), where);
  }
  return root;
}
