import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { baselineFromReport, scanSpacingSource, scanSpacingTree } from '../design/spacing-scale.mjs';
import { loadDesignContext } from '../design/load.mjs';
import { loadModes } from '../design/fingerprint-store.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(ROOT, 'design/fixtures');

test('spacing-scale: on-scale fixture reports no violations', () => {
  const report = scanSpacingTree({ root: join(FIXTURES, 'on-scale') });
  assert.equal(report.mode, 'report');
  assert.equal(report.status, 'pass');
  assert.equal(report.violations.length, 0);
});

test('spacing-scale: off-scale values are advisory in report mode', () => {
  const report = scanSpacingTree({ root: join(FIXTURES, 'off-scale') });
  assert.equal(report.mode, 'report');
  assert.equal(report.status, 'pass');
  assert.ok(report.violations.length > 0);
  for (const violation of report.violations) {
    assert.equal(violation.rule, 'spacing-scale');
    assert.equal(violation.kind, 'source');
    assert.equal(violation.severity, 'advisory');
    assert.equal('line' in violation, false);
    assert.equal(violation.fingerprint.length, 12);
  }
});

test('spacing-scale: two identical 23px values in one symbol get distinct occurrences', () => {
  const source = readFileSync(join(FIXTURES, 'off-scale/card.css'), 'utf8');
  const { tokens } = loadDesignContext();
  const modes = loadModes(JSON.parse(readFileSync(join(ROOT, 'design/modes.json'), 'utf8')));
  const violations = scanSpacingSource({
    file: 'card.css',
    source,
    spacing: tokens.spacing,
    modes,
  }).filter((v) => v.symbol === '.card' && v.value === '23px');
  assert.equal(violations.length, 2);
  assert.deepEqual(
    violations.map((v) => v.occurrence).sort(),
    [0, 1],
  );
  assert.notEqual(violations[0].fingerprint, violations[1].fingerprint);
});

test('spacing-scale: recorded baseline matches the off-scale fixture', () => {
  const report = scanSpacingTree({ root: join(FIXTURES, 'off-scale') });
  const recorded = JSON.parse(readFileSync(join(ROOT, 'design/baselines/spacing-scale.json'), 'utf8'));
  assert.deepEqual(baselineFromReport(report), recorded);
});
