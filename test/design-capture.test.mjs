import test from 'node:test';
import assert from 'node:assert/strict';

import { mutationFromJjSession } from '../design/adapter-jj.mjs';
import {
  PLAYWRIGHT_PIN,
  SETTLE,
  VIEWPORTS,
  captureFrames,
  createPlaywrightDriver,
} from '../design/capture.mjs';
import { resolveSliceRoute, SLICE_ROUTE } from '../design/eval.mjs';
import { resolveRoutes } from '../design/routes.mjs';

function mockDriver({ failAt } = {}) {
  const opens = [];
  return {
    opens,
    disposed: false,
    async open(args) {
      opens.push(args);
      if (failAt && opens.length === failAt) throw new Error('capture crashed');
      return { id: opens.length, ...args };
    },
    async screenshot(page) {
      return Buffer.from(`png:${page.route}:${page.viewport}`);
    },
    async a11y() {
      return [{ role: 'button', name: 'Save', focused: false }];
    },
    async close() {},
    async dispose() {
      this.disposed = true;
    },
  };
}

test('capture: pinned Playwright version and four viewports are declared', () => {
  assert.equal(PLAYWRIGHT_PIN, '1.64.1');
  assert.deepEqual([...VIEWPORTS], [320, 768, 1280, 1920]);
  assert.equal(SETTLE.waitUntil, 'networkidle');
  assert.equal(SETTLE.fontsReady, true);
});

test('capture: unresolved routes yield route-resolution error and no frames', async () => {
  const driver = mockDriver();
  const result = await captureFrames({
    routes: ['/missing'],
    resolveRoute: () => null,
    driver,
  });
  assert.equal(result.error.stage, 'route-resolution');
  assert.deepEqual(result.unresolved, ['/missing']);
  assert.equal(result.frames.length, 0);
  assert.equal(driver.opens.length, 0);
});

test('capture: empty adapter routes are unresolved, not guessed', async () => {
  const event = mutationFromJjSession({ sessionId: 's1', turn: 1, events: [] });
  assert.deepEqual(event.routes, []);
  const resolution = resolveRoutes({ routes: event.routes, resolveRoute: (route) => route });
  assert.equal(resolution.ok, false);
  assert.equal(resolution.error.stage, 'route-resolution');
});

test('capture: resolved fixture route renders four settle-gated viewports', async () => {
  const driver = mockDriver();
  const result = await captureFrames({
    routes: ['/slice'],
    resolveRoute: (route) => (route === '/slice' ? 'file:///slice/index.html' : null),
    driver,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.frames.length, 4);
  assert.deepEqual(
    result.frames.map((frame) => frame.viewport),
    [320, 768, 1280, 1920],
  );
  assert.equal(driver.opens.length, 4);
  for (const open of driver.opens) {
    assert.equal(open.settle.waitUntil, 'networkidle');
    assert.equal(open.settle.fontsReady, true);
  }
});

test('capture: crashed driver yields capture error', async () => {
  const driver = mockDriver({ failAt: 2 });
  const result = await captureFrames({
    routes: ['/slice'],
    resolveRoute: () => 'file:///slice/index.html',
    driver,
  });
  assert.equal(result.error.stage, 'capture');
  assert.match(result.error.message, /crashed/);
});

test('capture: live Playwright driver is skipped when the package is absent', async (t) => {
  try {
    await import('playwright');
  } catch {
    t.skip('playwright is not a harness dependency');
    return;
  }
  const driver = await createPlaywrightDriver();
  const result = await captureFrames({ driver, routes: [SLICE_ROUTE], resolveRoute: resolveSliceRoute });
  assert.equal(result.error, undefined);
  assert.equal(result.frames.length, VIEWPORTS.length);
  assert.ok(result.a11y.some(node => node.role === 'button' && node.name === 'Save'));
});
