import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RULE_IDS,
  deriveStatus,
  fingerprint,
} from '../design/contract.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('design contract: deriveStatus treats empty evaluation and errors as error', () => {
  assert.equal(deriveStatus([], [], [], undefined), 'error');
  assert.equal(deriveStatus([], ['spacing-scale'], ['/'], undefined), 'error');
  assert.equal(
    deriveStatus([], ['spacing-scale'], [], { stage: 'scan', message: 'boom' }),
    'error',
  );
  assert.equal(deriveStatus([{ severity: 'advisory' }], ['spacing-scale'], [], undefined), 'pass');
  assert.equal(deriveStatus([{ severity: 'blocking' }], ['spacing-scale'], [], undefined), 'blocked');
});

test('design contract: fingerprint ignores line numbers and distinguishes occurrence', () => {
  const base = {
    kind: 'source',
    rule: 'spacing-scale',
    file: 'card.css',
    symbol: '.card',
    value: '23px',
    occurrence: 0,
    severity: 'advisory',
  };
  const a = fingerprint(base);
  const withLine = fingerprint({ ...base, line: 12 });
  const second = fingerprint({ ...base, occurrence: 1 });
  assert.equal(a.length, 12);
  assert.equal(a, withLine);
  assert.notEqual(a, second);
  assert.equal(RULE_IDS.includes('spacing-scale'), true);
});

test('design contract: src/ has no design consumers', () => {
  const srcRoot = join(ROOT, 'src');
  const hits = [];
  function walk(dir) {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, name.name);
      if (name.isDirectory()) walk(p);
      else if (name.name.endsWith('.mjs') && /design\//.test(readFileSync(p, 'utf8'))) hits.push(p);
    }
  }
  walk(srcRoot);
  assert.deepEqual(hits, []);
});
