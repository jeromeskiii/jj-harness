import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadModes } from '../design/fingerprint-store.mjs';
import {
  PROMOTION,
  ReportCache,
  canPromote,
  promoteRule,
  regressionReport,
} from '../design/promotion.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const modes = loadModes(JSON.parse(readFileSync(join(ROOT, 'design/modes.json'), 'utf8')));
const baseline = JSON.parse(readFileSync(join(ROOT, 'design/baselines/spacing-scale.json'), 'utf8'));

test('promotion: spacing-scale stays report-only below the stats bar', () => {
  const decision = promoteRule(
    'spacing-scale',
    { runs: 1, falsePositives: 0, truePositives: 3 },
    modes,
  );
  assert.equal(decision.mode, 'report');
  assert.equal(decision.promoted, false);
  assert.equal(modes['spacing-scale'], 'report');
});

test('promotion: bar requires 30 runs, 5% FP, and 10 true positives', () => {
  assert.equal(PROMOTION.minRuns, 30);
  assert.equal(canPromote({ runs: 29, falsePositives: 0, truePositives: 10 }), false);
  assert.equal(canPromote({ runs: 30, falsePositives: 1, truePositives: 10 }), false);
  assert.equal(canPromote({ runs: 30, falsePositives: 0, truePositives: 9 }), false);
  assert.equal(canPromote({ runs: 30, falsePositives: 0, truePositives: 10 }), true);
  const decision = promoteRule(
    'spacing-scale',
    { runs: 30, falsePositives: 0, truePositives: 10 },
    modes,
  );
  assert.equal(decision.promoted, true);
  assert.equal(decision.mode, 'enforce');
});

test('promotion: cache returns the same report for rev+rule+file', () => {
  const cache = new ReportCache();
  const report = { status: 'pass', violations: [] };
  cache.set({ rev: 'r1', rule: 'spacing-scale', file: 'card.css' }, report);
  assert.equal(cache.get({ rev: 'r1', rule: 'spacing-scale', file: 'card.css' }), report);
  assert.equal(cache.get({ rev: 'r2', rule: 'spacing-scale', file: 'card.css' }), undefined);
});

test('promotion: regression report diffs fingerprints against the recorded baseline', () => {
  const diff = regressionReport({
    baseline: baseline.fingerprints,
    current: [...baseline.fingerprints.slice(1), 'aaaaaaaaaaaa'],
  });
  assert.deepEqual(diff.added, ['aaaaaaaaaaaa']);
  assert.equal(diff.resolved.length, 1);
  assert.equal(diff.unchanged.length, 2);
});
