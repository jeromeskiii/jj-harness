// D1 retention windows + K3 capture-time scrubbing helpers.
// Raw stream bodies: 7d · tool results: 30d · skeleton/args/usage/approvals/snapshots: 1y
// Per-session pin exempts bodies for live debugging but expires at 90d.
import { sha256Hex } from './canonical.mjs';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const RETENTION = {
  rawStreamMs: 7 * DAY_MS,
  toolResultMs: 30 * DAY_MS,
  skeletonMs: 365 * DAY_MS,
  pinMs: 90 * DAY_MS,
};

export function applyRetention(entries, { now = Date.now(), pinnedOverride } = {}) {
  const nowMs = typeof now === 'number' ? now : Date.parse(now);
  const header = entries[0];
  const createdAt = Date.parse(header.createdAt);
  const age = nowMs - createdAt;
  const pinnedFlag = pinnedOverride ?? Boolean(header.pinned);
  const pinExpired = pinnedFlag && age > RETENTION.pinMs;
  const pinnedActive = pinnedFlag && age <= RETENTION.pinMs;
  const summary = { header: { ...header }, scrubbedStreams: 0, scrubbedToolResults: 0, expiredSkeleton: 0, pinExpired };
  if (pinExpired) summary.header.pinned = false;
  summary.header.pinExpired = pinExpired;

  const out = [summary.header];
  for (const entry of entries.slice(1)) {
    const ev = JSON.parse(JSON.stringify(entry));
    const evAge = nowMs - Date.parse(ev.ts);
    const before = ev.data ?? {};
    switch (ev.type) {
      case 'llm/stream': {
        if (!pinnedActive && evAge > RETENTION.rawStreamMs && Array.isArray(before.rawStream)) {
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
        if (!pinnedActive && evAge > RETENTION.toolResultMs && typeof before.content === 'string' && !before.contentScrubbed) {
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
    // Everything older than one year degrades to an event skeleton.
    if (evAge > RETENTION.skeletonMs) {
      const keep = {};
      if (ev.type === 'llm/request' || ev.type === 'compaction' || ev.type === 'tool/call' || ev.type === 'tool/result') {
        // skeleton keeps args/usage/cache-hit/approvals/compaction snapshots (1y is the skeleton window,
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

export function writeScrubbedLog(log, { now, pinnedOverride } = {}) {
  const result = applyRetention(log.entries(), { now, pinnedOverride });
  const lines = result.entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
  return { ...result, text: lines };
}
