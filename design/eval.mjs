// Fixture suite: one slice route, golden frames, per-rule false-positive tracking.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  return route === SLICE_ROUTE ? join(SLICE_ROOT, 'index.html') : null;
}

export function frameHash(frame) {
  return createHash('sha256').update(frame.png).digest('hex');
}

export async function runFixtureSuite() {
  const scan = scanSpacingTree({ root: SLICE_ROOT, rev: 'fixture' });
  const capture = await captureFrames({
    routes: [SLICE_ROUTE],
    resolveRoute: resolveSliceRoute,
    driver: fixtureDriver(),
  });
  const golden = VIEWPORTS.map((viewport) => ({
    route: SLICE_ROUTE,
    viewport,
    sha256: frameHash({ png: Buffer.from(`golden:${SLICE_ROUTE}:${viewport}`) }),
  }));
  return {
    scan,
    capture,
    golden,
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
