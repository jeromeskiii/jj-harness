import test from 'node:test';
import assert from 'node:assert/strict';

import { POLICY, resolve } from '../design/policy.mjs';

const NOW = 1_700_000_000_000;
const req = { ruleId: 'spacing-scale', fingerprint: 'abc123def456' };

function actor(overrides = {}) {
  return { kind: 'policy', id: 'policy', verified: true, ...overrides };
}

test('waiver: agent request stays pending', () => {
  const waiver = resolve(req, actor({ kind: 'agent', id: 'agent-1' }), {
    now: NOW,
    autoApprovedThisTask: 0,
  });
  assert.equal(waiver.status, 'pending');
  assert.equal(waiver.reason, 'agent request');
  assert.equal('expiresAt' in waiver, false);
});

test('waiver: unverified actor stays pending', () => {
  const waiver = resolve(req, actor({ kind: 'human', id: 'h1', verified: false }), {
    now: NOW,
    autoApprovedThisTask: 0,
  });
  assert.equal(waiver.status, 'pending');
  assert.equal(waiver.reason, 'unverified actor');
});

test('waiver: verified human is approved with expiry from policy ttl', () => {
  const waiver = resolve(req, actor({ kind: 'human', id: 'h1' }), {
    now: NOW,
    autoApprovedThisTask: 0,
  });
  assert.equal(waiver.status, 'approved');
  assert.equal(waiver.by.id, 'h1');
  assert.equal(waiver.by.verified, true);
  assert.equal(waiver.expiresAt, NOW + POLICY['spacing-scale'].ttlMs);
});

test('waiver: critical rule ignores auto-approval', () => {
  const waiver = resolve(
    { ruleId: 'contrast', fingerprint: 'ffff00001111' },
    actor(),
    { now: NOW, autoApprovedThisTask: 0 },
  );
  assert.equal(waiver.status, 'pending');
  assert.equal(waiver.reason, 'critical rule');
});

test('waiver: non-auto-approvable rule stays pending', () => {
  const waiver = resolve(
    { ruleId: 'raw-color', fingerprint: 'ffff00002222' },
    actor(),
    { now: NOW, autoApprovedThisTask: 0 },
  );
  assert.equal(waiver.status, 'pending');
  assert.equal(waiver.reason, 'not auto-approvable');
});

test('waiver: auto-approval cap stays pending', () => {
  const waiver = resolve(req, actor(), { now: NOW, autoApprovedThisTask: 3 });
  assert.equal(waiver.status, 'pending');
  assert.equal(waiver.reason, 'auto-approval cap');
});

test('waiver: policy auto-approves under the cap with expiry', () => {
  const waiver = resolve(req, actor(), { now: NOW, autoApprovedThisTask: 2 });
  assert.equal(waiver.status, 'approved');
  assert.equal(waiver.expiresAt, NOW + POLICY['spacing-scale'].ttlMs);
  assert.equal(waiver.by.kind, 'policy');
});
