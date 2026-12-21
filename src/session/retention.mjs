// D1 retention windows + K3 capture-time scrubbing helpers.
// Defaults: raw stream bodies 7d · tool results 30d · skeleton/args/usage/approvals/snapshots 1y.
// Per-session pin exempts bodies for live debugging but expires at the pin cap (90d hosted).
// Windows are configured in days; the resolved policy is what applyRetention consumes.
import { sha256Hex } from './canonical.mjs';

export const DAY_MS = 24 * 60 * 60 * 1000;

// Hosted ceiling: a pin may never exempt bodies longer than this.
export const HOSTED_PIN_CAP_DAYS = 90;

export const DEFAULT_RETENTION_DAYS = Object.freeze({
  rawStreamDays: 7,
  toolResultDays: 30,
  skeletonDays: 365,
  pinDays: HOSTED_PIN_CAP_DAYS,
});

export class RetentionPolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RetentionPolicyError';
    this.code = 'RETENTION_POLICY_INVALID';
  }
}

// Fail closed: a typo or an out-of-order window must not silently keep or drop data.
export function resolveRetentionPolicy(overrides = {}) {
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new RetentionPolicyError('retention policy must be a JSON object');
  }
  const known = Object.keys(DEFAULT_RETENTION_DAYS);
  const unknown = Object.keys(overrides).filter((key) => !known.includes(key));
  if (unknown.length) throw new RetentionPolicyError(`unknown retention key(s): ${unknown.join(', ')}`);

  const days = { ...DEFAULT_RETENTION_DAYS, ...overrides };
  for (const key of known) {
    if (!Number.isFinite(days[key]) || days[key] <= 0) {
      throw new RetentionPolicyError(`${key} must be a positive number of days, got ${days[key]}`);
    }
  }
  if (days.pinDays > HOSTED_PIN_CAP_DAYS) {
    throw new RetentionPolicyError(`pinDays ${days.pinDays} exceeds the ${HOSTED_PIN_CAP_DAYS}d pin cap`);
  }
  // Bodies must expire before the skeleton does, so the windows must nest.
  if (!(days.rawStreamDays <= days.toolResultDays && days.toolResultDays <= days.skeletonDays)) {
    throw new RetentionPolicyError('windows must satisfy rawStreamDays <= toolResultDays <= skeletonDays');
  }

  return {
    days: { ...days },
    rawStreamMs: days.rawStreamDays * DAY_MS,
    toolResultMs: days.toolResultDays * DAY_MS,
    skeletonMs: days.skeletonDays * DAY_MS,
    pinMs: days.pinDays * DAY_MS,
  };
}

// Default policy in milliseconds, kept for callers that do not pass one.
export const RETENTION = resolveRetentionPolicy();

export function applyRetention(entries, { now = Date.now(), pinnedOverride, policy = RETENTION } = {}) {
  const nowMs = typeof now === 'number' ? now : Date.parse(now);
  const header = entries[0];
  const createdAt = Date.parse(header.createdAt);
  const age = nowMs - createdAt;
  const pinnedFlag = pinnedOverride ?? Boolean(header.pinned);
  const pinExpired = pinnedFlag && age > policy.pinMs;
  const pinnedActive = pinnedFlag && age <= policy.pinMs;
  const summary = {
    header: { ...header },
    scrubbedStreams: 0,
    scrubbedToolResults: 0,
    expiredSkeleton: 0,
    pinExpired,
    policy: { ...policy.days },
  };
  if (pinExpired) summary.header.pinned = false;
  summary.header.pinExpired = pinExpired;

  const out = [summary.header];
  for (const entry of entries.slice(1)) {
    const ev = JSON.parse(JSON.stringify(entry));
    const evAge = nowMs - Date.parse(ev.ts);
    const before = ev.data ?? {};
    switch (ev.type) {
      case 'llm/stream': {
        if (!pinnedActive && evAge > policy.rawStreamMs && Array.isArray(before.rawStream)) {
          const digest = sha256Hex(JSON.stringify(before.rawStream));
          ev.data = {
            ...before,
            rawStream: { scrubbed: true, sha256: digest, chunks: before.rawStream.length },
            bodyScrubbed: true,
          };
          summary.scrubbedStreams++;
        }
        break;
      }
      case 'tool/result': {
        if (!pinnedActive && evAge > policy.toolResultMs && typeof before.content === 'string' && !before.contentScrubbed) {
          const digest = sha256Hex(before.content);
          ev.data = {
            ...before,
            content: `[scrubbed sha256:${digest}]`,
            contentSha256: digest,
            contentScrubbed: true,
          };
          summary.scrubbedToolResults++;
        }
        break;
      }
      default:
        break;
    }
    // Everything older than the skeleton window degrades to an event skeleton.
    if (evAge > policy.skeletonMs) {
      const keep = {};
      if (ev.type === 'llm/request' || ev.type === 'compaction' || ev.type === 'tool/call' || ev.type === 'tool/result') {
        // skeleton keeps args/usage/cache-hit/approvals/compaction snapshots (the skeleton window is the limit;
        // beyond it only seq/ts/type survive).
        keep.scrubbedAfterRetention = true;
      }
      ev.data = keep;
      summary.expiredSkeleton++;
    }
    out.push(ev);
  }
  return { header: summary.header, entries: out, summary };
}

export function writeScrubbedLog(log, { now, pinnedOverride, policy } = {}) {
  const result = applyRetention(log.entries(), { now, pinnedOverride, policy });
  const lines = result.entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
  return { ...result, text: lines };
}
