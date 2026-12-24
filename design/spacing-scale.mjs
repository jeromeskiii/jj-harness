// Report-only spacing-scale scanner. Source locations never include line numbers.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

import { deriveStatus, fingerprint } from './contract.mjs';
import { FingerprintStore, loadModes, severityFor } from './fingerprint-store.mjs';
import { loadDesignContext } from './load.mjs';

const SCAN_EXT = new Set(['.css', '.scss', '.html', '.jsx', '.tsx', '.vue']);
const SPACING_DECL =
  /(?:^|[^\w-])((?:margin|padding|gap|row-gap|column-gap|inset)(?:-(?:top|right|bottom|left|block|inline|block-start|block-end|inline-start|inline-end))?)\s*:\s*([^;{}]+)/gi;
const PX_VALUE = /(-?\d*\.?\d+)px\b/g;

function walkFiles(root) {
  const out = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const st = statSync(path);
    if (st.isDirectory()) out.push(...walkFiles(path));
    else if (SCAN_EXT.has(extname(name))) out.push(path);
  }
  return out;
}

function currentSymbol(css, index) {
  const before = css.slice(0, index);
  const open = before.lastIndexOf('{');
  if (open === -1) return 'module';
  const selectorChunk = before.slice(0, open);
  const line = selectorChunk.split(/[{}]/).pop() ?? '';
  const symbol = line.trim().split('\n').pop()?.trim();
  return symbol || 'module';
}

export function scanSpacingSource({ file, source, spacing, modes, store }) {
  const allowed = new Set(spacing);
  const occurrence = new Map();
  const violations = [];
  SPACING_DECL.lastIndex = 0;
  let match;
  while ((match = SPACING_DECL.exec(source))) {
    const valueText = match[2];
    PX_VALUE.lastIndex = 0;
    let px;
    while ((px = PX_VALUE.exec(valueText))) {
      const amount = Number(px[1]);
      if (!Number.isFinite(amount) || allowed.has(amount)) continue;
      const symbol = currentSymbol(source, match.index);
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
