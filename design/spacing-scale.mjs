// Report-only spacing-scale scanner. Source locations never include line numbers.
import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

import { parse } from '@babel/parser';
import { parseDocument } from 'htmlparser2';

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

function* markupDeclarations(source, vue) {
  const document = parseDocument(source, { recognizeSelfClosing: vue });
  const pending = [...document.children].reverse();
  while (pending.length) {
    const node = pending.pop();
    if (!node.attribs) continue;
    if (node.name === 'style') {
      const preprocessor = /^(scss|sass|less)$/i.test(node.attribs.lang ?? '');
      const css = node.children.map(child => child.data ?? '').join('');
      yield* cssDeclarations(css, preprocessor);
      continue;
    }
    for (const [name, value] of Object.entries(node.attribs)) {
      if (name === 'style') {
        yield* cssDeclarations(value, false);
      } else if (vue && /^(?:v-bind)?:style(?:\.|$)/.test(name)) {
        // Parentheses force an object binding to parse as an expression.
        yield* declarations('binding.tsx', '(' + value + ')');
      }
    }
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
  }
}

function* declarations(file, source) {
  if (/\.(html|vue)$/i.test(file)) {
    yield* markupDeclarations(source, /\.vue$/i.test(file));
    return;
  }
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
    const partial = stripComments(source, true);
    for (const match of partial.matchAll(SPACING_DECL)) {
      const rest = partial.slice(match.index + match[0].length);
      const literal = /^(?:"([^"]*)"|'([^']*)'|(-?\d*\.?\d+)(?=\s*[,}]|\s*$))/.exec(rest);
      const value = literal ? literal[1] ?? literal[2] ?? literal[3] + 'px' : /^[^;{},]*/.exec(rest)[0];
      yield { symbol: 'module', value };
    }
    return;
  }
  yield* scriptDeclarations(tree.program);
}

function templateText(node) {
  // Drop numeric fragments attached to an unknown interpolation.
  return node.quasis.map((part, i) => {
    const text = part.value.cooked ?? part.value.raw;
    const whole = i === 0 ? text : text.replace(/^[\d.]+px\b/i, '');
    return part.tail ? whole : whole.replace(/-?[\d.]+px$/i, '');
  }).join(' ');
}

// Only follow expressions whose value can be returned. Arguments, tests and
// type annotations are not themselves spacing values.
function* values(node, css = false) {
  if (!node) return;
  switch (node.type) {
    case 'StringLiteral': yield node.value; break;
    case 'TemplateLiteral':
      // scriptDeclarations already scans CSS templates, including nested ones.
      if (!css) yield templateText(node);
      break;
    case 'NumericLiteral': if (!css) yield node.value + 'px'; break;
    case 'UnaryExpression':
      if (!css && ['+', '-'].includes(node.operator) && node.argument.type === 'NumericLiteral') {
        yield node.operator + node.argument.value + 'px';
      }
      break;
    case 'ConditionalExpression':
      yield* values(node.consequent, css);
      yield* values(node.alternate, css);
      break;
    case 'LogicalExpression':
      if (node.operator !== '&&') yield* values(node.left, css);
      yield* values(node.right, css);
      break;
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
    case 'ParenthesizedExpression':
      yield* values(node.expression, css);
      break;
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      if (css) yield* values(node.body, true);
      break;
    case 'BlockStatement':
      if (css) for (const statement of node.body) yield* values(statement, true);
      break;
    case 'ReturnStatement':
      if (css) yield* values(node.argument, true);
      break;
  }
}

function* scriptDeclarations(node, symbol = 'module') {
  if (!node?.type) return;
  if (node.type === 'VariableDeclarator' || node.type === 'FunctionDeclaration') {
    symbol = node.id?.name ?? symbol;
  }
  if (node.type === 'TemplateLiteral') {
    yield* cssDeclarations(templateText(node), false, symbol);
    for (const expression of node.expressions) yield* scriptDeclarations(expression, symbol);
    return;
  }
  if (node.type === 'TaggedTemplateExpression') {
    const template = node.quasi;
    yield* cssDeclarations(templateText(template), false, symbol);
    for (const expression of template.expressions) {
      for (const css of values(expression, true)) yield* cssDeclarations(css, false, symbol);
      yield* scriptDeclarations(expression, symbol);
    }
    return;
  }
  if (node.type === 'ObjectProperty' && (!node.computed || node.key.type === 'StringLiteral')) {
    const key = node.key.name ?? node.key.value;
    if (typeof key === 'string' && SPACING_PROPERTY.test(key)) {
      for (const value of values(node.value)) yield { symbol, value };
    } else if (key != null) {
      symbol = symbol + '.' + key;
    }
  }
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) {
      for (const entry of child) yield* scriptDeclarations(entry, symbol);
    } else if (child?.type) {
      yield* scriptDeclarations(child, symbol);
    }
  }
}

function* cssDeclarations(source, lineComments, owner = 'module') {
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
    const selector = stack.at(-1);
    const symbol = selector && owner !== 'module' ? owner + ' ' + selector : selector ?? owner;
    yield { symbol, value };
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
