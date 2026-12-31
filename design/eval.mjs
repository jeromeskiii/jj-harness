// Fixture suite: one slice route, golden frames, per-rule false-positive tracking.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { captureFrames, VIEWPORTS } from './capture.mjs';
import { scanSpacingTree } from './spacing-scale.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SLICE_ROUTE = '/slice';
export const SLICE_ROOT = join(HERE, 'fixtures/slice');

export function fixtureDriver() {
  return {
    async open({ route, viewport, settle }) {
      if (settle?.waitUntil !== 'networkidle' || settle?.fontsReady !== true) {
        throw new Error('capture started before settle');
      }
      return { route, viewport };
    },
    async screenshot(page) {
      return Buffer.from(`golden:${page.route}:${page.viewport}`);
    },
    async a11y() {
      return [
        { role: 'heading', name: 'Slice route', focused: false },
        { role: 'button', name: 'Save', focused: false },
      ];
    },
    async close() {},
  };
}

export function resolveSliceRoute(route) {
  return route === SLICE_ROUTE ? pathToFileURL(join(SLICE_ROOT, 'index.html')).href : null;
}

export function frameHash(frame) {
  return createHash('sha256').update(frame.png).digest('hex');
}

export async function runFixtureSuite({ driver = fixtureDriver() } = {}) {
  const scan = scanSpacingTree({ root: SLICE_ROOT, rev: 'fixture' });
  const capture = await captureFrames({
    routes: [SLICE_ROUTE],
    resolveRoute: resolveSliceRoute,
    driver,
  });
  const golden = loadGoldenFrames();
  if (capture.error) throw new Error(`fixture capture failed: ${capture.error.message}`);
  if (golden.route !== SLICE_ROUTE || golden.frames.length !== VIEWPORTS.length ||
      capture.frames.length !== VIEWPORTS.length) {
    throw new Error('golden frame set mismatch');
  }
  for (const [i, frame] of capture.frames.entries()) {
    const expected = golden.frames[i];
    if (frame.route !== SLICE_ROUTE || frame.viewport !== VIEWPORTS[i] ||
        expected.route !== frame.route || expected.viewport !== frame.viewport ||
        expected.sha256 !== frameHash(frame)) {
      throw new Error(`golden mismatch for ${frame.route} at ${frame.viewport}px`);
    }
  }
  return {
    scan,
    capture,
    golden: golden.frames,
    stats: {
      'spacing-scale': {
        runs: 1,
        falsePositives: 0,
        truePositives: scan.violations.length,
      },
    },
  };
}

export function loadGoldenFrames() {
  return JSON.parse(readFileSync(join(HERE, 'fixtures/golden/slice-frames.json'), 'utf8'));
}
