import test from 'node:test';
import assert from 'node:assert/strict';

import { VIEWPORTS } from '../design/capture.mjs';
import { loadGoldenFrames, runFixtureSuite, SLICE_ROUTE } from '../design/eval.mjs';

test('eval: fixture suite scans the slice route and matches golden frames', async () => {
  const result = await runFixtureSuite();
  const golden = loadGoldenFrames();
  assert.equal(result.scan.status, 'pass');
  assert.equal(result.scan.violations.length, 0);
  assert.equal(result.capture.error, undefined);
  assert.equal(result.capture.frames.length, 4);
  assert.deepEqual(
    result.golden.map((frame) => frame.viewport),
    [...VIEWPORTS],
  );
  assert.deepEqual(result.golden, golden.frames);
  assert.equal(golden.route, SLICE_ROUTE);
  assert.equal(result.stats['spacing-scale'].falsePositives, 0);
});

test('eval: unresolved slice capture stays error', async () => {
  const { captureFrames } = await import('../design/capture.mjs');
  const captured = await captureFrames({
    routes: [],
    resolveRoute: () => 'should-not-run',
    driver: { open() { throw new Error('must not capture'); } },
  });
  assert.equal(captured.error.stage, 'route-resolution');
});
