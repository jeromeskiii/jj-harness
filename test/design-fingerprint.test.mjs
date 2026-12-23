import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RULE_IDS, fingerprint } from '../design/contract.mjs';
import {
  FingerprintCollisionError,
  FingerprintStore,
  loadModes,
  severityFor,
} from '../design/fingerprint-store.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function sourceViolation(overrides = {}) {
  const base = {
    kind: 'source',
    rule: 'spacing-scale',
    file: 'card.css',
    symbol: '.card',
    value: '23px',
    occurrence: 0,
    severity: 'advisory',
    ...overrides,
  };
  return { ...base, fingerprint: fingerprint(base) };
}

test('design fingerprint store: identical triples stay unique by occurrence', () => {
  const store = new FingerprintStore();
  const first = store.add(sourceViolation({ occurrence: 0 }));
  const second = store.add(sourceViolation({ occurrence: 1 }));
  assert.notEqual(first.fingerprint, second.fingerprint);
  assert.equal(store.size, 2);
});

test('design fingerprint store: re-adding the same violation is idempotent', () => {
  const store = new FingerprintStore();
  const v = sourceViolation();
  store.add(v);
  store.add(v);
  assert.equal(store.size, 1);
});

test('design fingerprint store: distinct payloads cannot share a fingerprint', () => {
  const store = new FingerprintStore();
  store.add(sourceViolation());
  assert.throws(
    () => store.add({ ...sourceViolation(), value: '24px' }),
    (err) => err instanceof FingerprintCollisionError && err.code === 'FINGERPRINT_COLLISION',
  );
});

test('design fingerprint store: combinatorial source locations stay collision-free', () => {
  const store = new FingerprintStore();
  for (const file of ['a.css', 'b.css', 'c.css']) {
    for (const symbol of ['.card', '.button', 'module']) {
      for (const value of ['7px', '23px', '10px']) {
        for (const occurrence of [0, 1, 2]) {
          store.add(sourceViolation({ file, symbol, value, occurrence }));
        }
      }
    }
  }
  assert.equal(store.size, 3 * 3 * 3 * 3);
});

test('design modes: every rule ships report-only', () => {
  const modes = loadModes(JSON.parse(readFileSync(join(ROOT, 'design/modes.json'), 'utf8')));
  for (const rule of RULE_IDS) {
    assert.equal(modes[rule], 'report');
    assert.equal(severityFor(rule, modes), 'advisory');
  }
});
