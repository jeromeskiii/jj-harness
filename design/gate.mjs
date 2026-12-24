// Enforcement: status, caps, and blocked results. Capture crashes become error, never pass.
import { deriveStatus } from './contract.mjs';
import { captureFrames } from './capture.mjs';
import { scanSpacingTree } from './spacing-scale.mjs';
import { selectTier, tierNeedsCapture } from './tier.mjs';

export const CAPS = Object.freeze({
  repairRounds: 3,
  criticDefects: 5,
  identicalFailures: 2,
  criticCalls: 4,
  newBlockingRegressions: 0,
});

function digest(report) {
  return {
    status: report.status,
    fingerprints: report.violations.map((v) => v.fingerprint).sort(),
  };
}

function sameDigest(a, b) {
  return a?.status === b?.status && JSON.stringify(a?.fingerprints) === JSON.stringify(b?.fingerprints);
}

export function blockedResult({ taskId, rev, reason, remaining, attempts, frames, report, waivers }) {
  return {
    taskId,
    rev,
    reason,
    remaining,
    attempts,
    evidence: { frames: frames ?? [], report },
    waivers: waivers ?? [],
  };
}

export async function runGate({
  taskId,
  rev,
  event,
  sourceRoot,
  resolveRoute,
  driver,
  changeClass = 'mutation',
  roundCount = 0,
  completionAttempt = false,
  criticCalls = 0,
  criticDefects = 0,
  attempts = [],
  waivers = [],
  pendingWaiver = false,
} = {}) {
  const tier = selectTier({ changeClass, roundCount, completionAttempt });
  const routes = event?.routes ?? [];
  const evaluated = [];
  const unresolved = [];
  let error;
  let violations = [];
  let frames = [];
  let a11y;

  if (sourceRoot) {
    const scan = scanSpacingTree({ root: sourceRoot, rev });
    violations = scan.violations;
    evaluated.push('spacing-scale');
  }

  if (tierNeedsCapture(tier)) {
    if (!routes.length) {
      unresolved.push('(none)');
      error = { stage: 'route-resolution', message: 'no adapter-resolved routes' };
    } else {
      const captured = await captureFrames({ routes, resolveRoute, driver });
      frames = captured.frames;
      a11y = captured.a11y;
      if (captured.error) error = captured.error;
      if (captured.unresolved?.length) unresolved.push(...captured.unresolved);
      if (!captured.error && !captured.unresolved?.length) evaluated.push('capture');
    }
  }

  const report = {
    rev,
    tier,
    status: deriveStatus(violations, evaluated, unresolved, error),
    violations,
    ...(frames.length ? { frames } : {}),
    ...(a11y?.length ? { a11y } : {}),
    ...(error ? { error } : {}),
  };

  const attemptsNext = [...attempts, digest(report)];
  const identical = attemptsNext.length >= 2 && sameDigest(attemptsNext.at(-1), attemptsNext.at(-2));
  const identicalCount = identical
    ? attemptsNext.filter((item, i, arr) => i > 0 && sameDigest(item, arr[i - 1])).length
    : 0;

  let blocked = null;
  if (error?.stage === 'route-resolution' || unresolved.length) {
    blocked = blockedResult({
      taskId,
      rev,
      reason: 'unresolved-route',
      remaining: violations,
      attempts: attemptsNext,
      frames,
      report,
      waivers,
    });
  } else if (pendingWaiver) {
    blocked = blockedResult({
      taskId,
      rev,
      reason: 'waiver-pending',
      remaining: violations,
      attempts: attemptsNext,
      frames,
      report,
      waivers,
    });
  } else if (roundCount >= CAPS.repairRounds) {
    blocked = blockedResult({
      taskId,
      rev,
      reason: 'round-cap',
      remaining: violations,
      attempts: attemptsNext,
      frames,
      report,
      waivers,
    });
  } else if (identicalCount >= CAPS.identicalFailures) {
    blocked = blockedResult({
      taskId,
      rev,
      reason: 'identical-failure',
      remaining: violations,
      attempts: attemptsNext,
      frames,
      report,
      waivers,
    });
  } else if (criticCalls >= CAPS.criticCalls || criticDefects > CAPS.criticDefects) {
    blocked = blockedResult({
      taskId,
      rev,
      reason: 'critic-cap',
      remaining: violations,
      attempts: attemptsNext,
      frames,
      report,
      waivers,
    });
  }

  return { report, blocked, tier, attempts: attemptsNext, identicalFailure: identical };
}
