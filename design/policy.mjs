// Waiver resolution. Pending and approved are separate shapes; expiry is required on approve.
export const CRITICAL = new Set(['contrast', 'focus-order', 'heading-order']);
export const PER_TASK_AUTO_CAP = 3;

export const POLICY = Object.freeze({
  'raw-color': { autoApprove: false, ttlMs: 3_600_000 },
  'spacing-scale': { autoApprove: true, ttlMs: 3_600_000 },
  'font-family': { autoApprove: false, ttlMs: 3_600_000 },
  'z-index-literal': { autoApprove: true, ttlMs: 3_600_000 },
  contrast: { autoApprove: true, ttlMs: 3_600_000 },
  overflow: { autoApprove: false, ttlMs: 3_600_000 },
  clip: { autoApprove: false, ttlMs: 3_600_000 },
  'focus-order': { autoApprove: true, ttlMs: 3_600_000 },
  'heading-order': { autoApprove: true, ttlMs: 3_600_000 },
  'component-reuse': { autoApprove: false, ttlMs: 3_600_000 },
  'primary-action-count': { autoApprove: false, ttlMs: 3_600_000 },
  gradient: { autoApprove: true, ttlMs: 3_600_000 },
  'decorative-card': { autoApprove: true, ttlMs: 3_600_000 },
});

function pending(req, reason) {
  return {
    status: 'pending',
    ruleId: req.ruleId,
    fingerprint: req.fingerprint,
    reason,
  };
}

function approve(req, actor, now) {
  const ttlMs = POLICY[req.ruleId]?.ttlMs;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error(`no waiver expiry configured for ${req.ruleId}`);
  }
  return {
    status: 'approved',
    ruleId: req.ruleId,
    fingerprint: req.fingerprint,
    by: { kind: actor.kind, id: actor.id, verified: true },
    approvedAt: now,
    expiresAt: now + ttlMs,
  };
}

export function resolve(req, actor, ctx) {
  if (actor.kind === 'agent') return pending(req, 'agent request');
  if (!actor.verified) return pending(req, 'unverified actor');
  if (actor.kind === 'human') return approve(req, actor, ctx.now);
  const policy = POLICY[req.ruleId];
  if (CRITICAL.has(req.ruleId)) return pending(req, 'critical rule');
  if (!policy?.autoApprove) return pending(req, 'not auto-approvable');
  if (ctx.autoApprovedThisTask >= PER_TASK_AUTO_CAP) return pending(req, 'auto-approval cap');
  return approve(req, actor, ctx.now);
}
