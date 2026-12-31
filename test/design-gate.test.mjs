import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { mutationFromJjSession } from '../design/adapter-jj.mjs';
import { CAPS, runGate } from '../design/gate.mjs';
import { selectTier } from '../design/tier.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ON_SCALE = join(ROOT, 'design/fixtures/on-scale');

function mockDriver({ crash = false } = {}) {
  return {
    async open({ route, viewport }) {
      if (crash) throw new Error('browser died');
      return { route, viewport };
    },
    async screenshot(page) {
      return Buffer.from(`png:${page.viewport}`);
    },
    async close() {},
  };
}

test('gate: fast tier source scan of on-scale fixture can pass without routes', async () => {
  const result = await runGate({
    taskId: 't1',
    rev: 'r1',
    event: { routes: [] },
    sourceRoot: ON_SCALE,
    changeClass: 'mutation',
  });
  assert.equal(result.tier, 'fast');
  assert.equal(result.report.status, 'pass');
  assert.equal(result.blocked, null);
});

test('gate: standard tier with unresolved jj-harness routes is error', async () => {
  const event = mutationFromJjSession({ sessionId: 's1', turn: 2, events: [] });
  const result = await runGate({
    taskId: event.taskId,
    rev: event.rev,
    event,
    sourceRoot: ON_SCALE,
    changeClass: 'batch',
  });
  assert.equal(selectTier({ changeClass: 'batch' }), 'standard');
  assert.equal(result.report.status, 'error');
  assert.equal(result.report.error.stage, 'route-resolution');
  assert.equal(result.blocked.reason, 'unresolved-route');
});

test('gate: crashed capture yields error, not pass', async () => {
  const result = await runGate({
    taskId: 't2',
    rev: 'r2',
    event: { routes: ['/slice'] },
    sourceRoot: ON_SCALE,
    resolveRoute: () => 'file:///slice/index.html',
    driver: mockDriver({ crash: true }),
    changeClass: 'batch',
  });
  assert.equal(result.report.status, 'error');
  assert.equal(result.report.error.stage, 'capture');
});

test('gate: resolved capture on standard tier can pass', async () => {
  const result = await runGate({
    taskId: 't3',
    rev: 'r3',
    event: { routes: ['/slice'] },
    sourceRoot: ON_SCALE,
    resolveRoute: () => 'file:///slice/index.html',
    driver: mockDriver(),
    changeClass: 'batch',
  });
  assert.equal(result.report.status, 'pass');
  assert.equal(result.report.frames.length, 4);
});

test('gate: nothing evaluated is error', async () => {
  const result = await runGate({
    taskId: 't4',
    rev: 'r4',
    event: { routes: [] },
    changeClass: 'mutation',
  });
  assert.equal(result.report.status, 'error');
});

test('gate: repair round cap returns blocked result', async () => {
  const result = await runGate({
    taskId: 't5',
    rev: 'r5',
    event: { routes: ['/slice'] },
    sourceRoot: ON_SCALE,
    resolveRoute: () => 'file:///slice/index.html',
    driver: mockDriver(),
    roundCount: CAPS.repairRounds,
  });
  assert.equal(result.report.status, 'pass');
  assert.equal(result.blocked.reason, 'round-cap');
});

test('gate: pending waiver blocks completion', async () => {
  const result = await runGate({
    taskId: 't6',
    rev: 'r6',
    event: { routes: [] },
    sourceRoot: ON_SCALE,
    pendingWaiver: true,
    waivers: [{ status: 'pending', ruleId: 'spacing-scale' }],
  });
  assert.equal(result.blocked.reason, 'waiver-pending');
});
