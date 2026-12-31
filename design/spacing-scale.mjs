// Report-only spacing-scale scanner. Source locations never include line numbers.
import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

import { deriveStatus, fingerprint } from './contract.mjs';
import { FingerprintStore, loadModes, severityFor } from './fingerprint-store.mjs';
import { loadDesignContext } from './load.mjs';

const SCAN_EXT = new Set(['.css', '.scss', '.html', '.jsx', '.tsx', '.vue']);
const SPACING_DECL =
  /(?<![\w-])(?:margin|padding|gap|row-?gap|column-?gap|inset)(?:-?(?:top|right|bottom|left|block|inline|block-?start|block-?end|inline-?start|inline-?end))?\s*:\s*/gi;
const PX_VALUE = /(-?\d*\.?\d+)px\b/g;

function walkFiles(root) {
  const out = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const st = lstatSync(path);
    if (st.isDirectory()) out.push(...walkFiles(path));
    else if (st.isFile() && SCAN_EXT.has(extname(name))) out.push(path);
  }
  return out;
}

function stripComments(source, lineComments) {
  // Match escapes before looking for comments. An escaped slash followed by
  // a regex closing delimiter is not the start of a line comment.
  return source.replace(/\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/g,
    token => token.startsWith('/*') || (lineComments && token.startsWith('//')) ? ' ' : token);
}

function* declarations(file, source) {
  const jsx = /\.[jt]sx$/i.test(file);
  const text = stripComments(source, jsx || file.endsWith('.scss'));
  // Track template boundaries outside strings so CSS in styled components
  // uses CSS units, while adjacent object properties use JSX values.
  const literals = /\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60/g;
  const boundaries = jsx
    ? Array.from(text.matchAll(literals)).filter(token => token[0] === '\x60')
    : [];
  let boundary = 0;
  const stack = [];
  let cursor = 0;
  let start = 0;
  for (const match of text.matchAll(SPACING_DECL)) {
    // The match starts at the property, even when it immediately follows a brace.
    for (; cursor < match.index; cursor++) {
      const ch = text[cursor];
      if (ch === '{') {
        stack.push(text.slice(start, cursor).trim().split('\n').at(-1)?.trim() || stack.at(-1) || 'module');
      } else if (ch === '}') {
        stack.pop();
      }
      if ('{};'.includes(ch)) start = cursor + 1;
    }
    const rest = text.slice(match.index + match[0].length);
    let value = /^[^;{}\x60]*/.exec(rest)[0];
    while (boundary < boundaries.length && boundaries[boundary].index < match.index) boundary++;
    if (jsx && boundary % 2 === 0) {
      const literal = /^(?:"([^"]*)"|'([^']*)'|(-?\d*\.?\d+)(?=\s*[,}]))/.exec(rest);
      if (!literal) continue;
      value = literal[1] ?? literal[2] ?? literal[3] + 'px';
    }
    yield { symbol: stack.at(-1) ?? 'module', value };
  }
}

export function scanSpacingSource({ file, source, spacing, modes, store }) {
  const allowed = new Set(spacing);
  const occurrence = new Map();
  const violations = [];
  for (const { symbol, value: valueText } of declarations(file, source)) {
    PX_VALUE.lastIndex = 0;
    let px;
    while ((px = PX_VALUE.exec(valueText))) {
      const amount = Number(px[1]);
      if (!Number.isFinite(amount) || allowed.has(amount)) continue;
      const value = `${px[1]}px`;
      const triple = `${file}\0${symbol}\0${value}`;
      const n = occurrence.get(triple) ?? 0;
      occurrence.set(triple, n + 1);
      const draft = {
        kind: 'source',
        rule: 'spacing-scale',
        file,
        symbol,
        value,
        occurrence: n,
        severity: severityFor('spacing-scale', modes),
      };
      const violation = { ...draft, fingerprint: fingerprint(draft) };
      violations.push(store ? store.add(violation) : violation);
    }
  }
  return violations;
}

export function scanSpacingTree({
  root,
  tokens,
  modes,
  rev = 'workspace',
} = {}) {
  const context = tokens ? { tokens } : loadDesignContext();
  const modeTable = modes ?? loadModes(JSON.parse(readFileSync(new URL('./modes.json', import.meta.url), 'utf8')));
  const store = new FingerprintStore();
  const files = walkFiles(root);
  const violations = [];
  for (const abs of files) {
    const file = relative(root, abs).split('\\').join('/');
    const source = readFileSync(abs, 'utf8');
    violations.push(
      ...scanSpacingSource({
        file,
        source,
        spacing: context.tokens.spacing,
        modes: modeTable,
        store,
      }),
    );
  }
  const evaluated = ['spacing-scale'];
  return {
    rev,
    tier: 'fast',
    status: deriveStatus(violations, evaluated, [], undefined),
    violations,
    mode: modeTable['spacing-scale'],
  };
}

export function baselineFromReport(report) {
  return {
    rule: 'spacing-scale',
    mode: report.mode,
    status: report.status,
    count: report.violations.length,
    fingerprints: report.violations.map((v) => v.fingerprint).sort(),
  };
}
