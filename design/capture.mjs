// Settle-gated capture at the four draft viewports. Playwright is pinned and optional.
import { resolveRoutes } from './routes.mjs';

export const PLAYWRIGHT_PIN = '1.64.1';
export const VIEWPORTS = Object.freeze([320, 768, 1280, 1920]);
export const SETTLE = Object.freeze({
  waitUntil: 'networkidle',
  fontsReady: true,
});

export async function loadPinnedPlaywright(importer = (spec, options) => import(spec, options)) {
  let playwright;
  try {
    playwright = await importer('playwright');
  } catch (err) {
    const error = new Error(`playwright@${PLAYWRIGHT_PIN} is not installed`);
    error.code = 'PLAYWRIGHT_MISSING';
    error.cause = err;
    throw error;
  }
  if (!playwright?.chromium) {
    const error = new Error('playwright chromium API missing');
    error.code = 'PLAYWRIGHT_INVALID';
    throw error;
  }
  const metadata = await importer('playwright/package.json', { with: { type: 'json' } });
  const version = metadata.default?.version ?? metadata.version;
  if (version !== PLAYWRIGHT_PIN) {
    const error = new Error(`expected playwright@${PLAYWRIGHT_PIN}, found ${version}`);
    error.code = 'PLAYWRIGHT_VERSION';
    throw error;
  }
  return { playwright, version };
}

export async function createPlaywrightDriver({ importer } = {}) {
  const { playwright } = await loadPinnedPlaywright(importer);
  const browser = await playwright.chromium.launch({ headless: true });
  return {
    pin: PLAYWRIGHT_PIN,
    async open({ url, viewport }) {
      const page = await browser.newPage({
        viewport: { width: viewport, height: 900 },
      });
      await page.goto(url, { waitUntil: SETTLE.waitUntil });
      if (SETTLE.fontsReady) {
        await page.evaluate(() => document.fonts.ready);
      }
      return page;
    },
    async screenshot(page) {
      return page.screenshot({ type: 'png' });
    },
    async a11y(page) {
      const session = await page.context().newCDPSession(page);
      try {
        const { nodes } = await session.send('Accessibility.getFullAXTree');
        return nodes.filter(node => !node.ignored).map(node => ({
          role: node.role?.value ?? '',
          name: node.name?.value ?? '',
          focused: node.properties?.some(prop => prop.name === 'focused' && prop.value?.value === true) ?? false,
        }));
      } finally {
        await session.detach();
      }
    },
    async close(page) {
      await page.close();
    },
    async dispose() {
      await browser.close();
    },
  };
}

export async function captureFrames({
  routes,
  resolveRoute,
  driver,
  viewports = VIEWPORTS,
} = {}) {
  const frames = [];
  const a11y = [];
  try {
    const resolution = resolveRoutes({ routes, resolveRoute });
    if (!resolution.ok) {
      return {
        frames: [],
        a11y: [],
        unresolved: resolution.unresolved,
        error: resolution.error,
        settle: SETTLE,
        viewports: [...viewports],
      };
    }
    if (!driver) {
      return {
        frames: [],
        a11y: [],
        unresolved: [],
        error: { stage: 'capture', message: 'capture driver missing' },
        settle: SETTLE,
        viewports: [...viewports],
      };
    }
    for (const { route, target } of resolution.resolved) {
      for (const viewport of viewports) {
        const page = await driver.open({ url: target, viewport, route, settle: SETTLE });
        try {
          const png = await driver.screenshot(page);
          frames.push({ route, viewport, png });
          if (typeof driver.a11y === 'function') {
            a11y.push(...(await driver.a11y(page)));
          }
        } finally {
          await driver.close(page);
        }
      }
    }
    return {
      frames,
      a11y,
      unresolved: [],
      error: undefined,
      settle: SETTLE,
      viewports: [...viewports],
    };
  } catch (err) {
    return {
      frames,
      a11y,
      unresolved: [],
      error: { stage: 'capture', message: err?.message ?? String(err) },
      settle: SETTLE,
      viewports: [...viewports],
    };
  } finally {
    if (typeof driver?.dispose === 'function') {
      try {
        await driver.dispose();
      } catch {
        // dispose failures must not hide the capture result
      }
    }
  }
}
