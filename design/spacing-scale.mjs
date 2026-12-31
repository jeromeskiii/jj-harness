// Report-only spacing-scale scanner. Source locations never include line numbers.
import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

import { parse } from '@babel/parser';

import { deriveStatus, fingerprint } from './contract.mjs';
import { FingerprintStore, loadModes, severityFor } from './fingerprint-store.mjs';
import { loadDesignContext } from './load.mjs';

const SCAN_EXT = new Set(['.css', '.scss', '.html', '.jsx', '.tsx', '.vue']);
const PROPERTY = '(?:margin|padding|gap|row-?gap|column-?gap|inset)(?:-?(?:top|right|bottom|left|block|inline|block-?start|block-?end|inline-?start|inline-?end))?';
const SPACING_PROPERTY = new RegExp('^' + PROPERTY + '$', 'i');
const SPACING_DECL = new RegExp('(?<![\\w-])' + PROPERTY + '\\s*:\\s*', 'gi');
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
  if (!/\.[jt]sx$/i.test(file)) {
    yield* cssDeclarations(source, file.endsWith('.scss'));
    return;
  }

  // Read actual syntax nodes so comments, regexes and interpolated code cannot
  // change how a following property is interpreted.
  let tree;
  try {
    tree = parse(source, {
      sourceType: 'unambiguous',
      plugins: file.endsWith('.tsx') ? ['jsx', 'typescript'] : ['jsx'],
      errorRecovery: true,
      attachComment: false,
    });
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // An editor may be midway through an incomplete JSX element.
    yield* cssDeclarations(source, true);
    return;
  }
  yield* scriptDeclarations(tree.program);
}

function* scriptDeclarations(node) {
  if (!node?.type) return;
  if (node.type === 'TemplateLiteral') {
    // Keep CSS blocks intact across interpolation holes. Scan the expressions
    // independently so nested JSX retains JavaScript numeric pixel semantics.
    yield* cssDeclarations(node.quasis.map(part => part.value.raw).join(' '), false);
    for (const expression of node.expressions) yield* scriptDeclarations(expression);
    return;
  }
  if (node.type === 'ObjectProperty' && (!node.computed || node.key.type === 'StringLiteral')) {
    const key = node.key.name ?? node.key.value;
    const literal = node.value;
    let value;
    if (literal.type === 'TemplateLiteral') value = literal.quasis.map(part => part.value.raw).join(' ');
    if (literal.type === 'StringLiteral') value = literal.value;
    if (literal.type === 'NumericLiteral') value = literal.value + 'px';
    if (literal.type === 'UnaryExpression' && literal.operator === '-' && literal.argument.type === 'NumericLiteral') {
      value = '-' + literal.argument.value + 'px';
    }
    if (typeof key === 'string' && value != null && SPACING_PROPERTY.test(key)) {
      yield { symbol: 'module', value };
    }
  }
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) {
      for (const entry of child) yield* scriptDeclarations(entry);
    } else if (child?.type) {
      yield* scriptDeclarations(child);
    }
  }
}

function* cssDeclarations(source, lineComments) {
  const text = stripComments(source, lineComments);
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
    const value = /^[^;{}]*/.exec(rest)[0];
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
