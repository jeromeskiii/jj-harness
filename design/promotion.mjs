// Promotion is stats-driven. Rules that miss the bar stay report-only.
export const PROMOTION = Object.freeze({
  minRuns: 30,
  maxFalsePositiveRate: 0.05,
  minTruePositives: 10,
});

export function falsePositiveRate(stats) {
  const flagged = (stats.falsePositives ?? 0) + (stats.truePositives ?? 0);
  if (flagged === 0) return 0;
  return (stats.falsePositives ?? 0) / flagged;
}

export function canPromote(stats) {
  return (
    (stats.runs ?? 0) >= PROMOTION.minRuns &&
    falsePositiveRate(stats) <= PROMOTION.maxFalsePositiveRate &&
    (stats.truePositives ?? 0) >= PROMOTION.minTruePositives
  );
}

export function promoteRule(rule, stats, modes) {
  if (modes[rule] === 'enforce') {
    return { rule, mode: 'enforce', promoted: false, reason: 'already enforce' };
  }
  if (!canPromote(stats)) {
    return {
      rule,
      mode: 'report',
      promoted: false,
      reason: 'stats below promotion bar',
      stats: {
        runs: stats.runs ?? 0,
        falsePositiveRate: falsePositiveRate(stats),
        truePositives: stats.truePositives ?? 0,
      },
    };
  }
  return { rule, mode: 'enforce', promoted: true, reason: 'stats cleared bar' };
}

export class ReportCache {
  constructor() {
    this._entries = new Map();
  }

  key({ rev, rule, file }) {
    return `${rev}\0${rule}\0${file}`;
  }

  get(parts) {
    return this._entries.get(this.key(parts));
  }

  set(parts, report) {
    this._entries.set(this.key(parts), report);
    return report;
  }
}

export function regressionReport({ baseline = [], current = [] } = {}) {
  const before = new Set(baseline);
  const after = new Set(current);
  return {
    added: current.filter((fp) => !before.has(fp)).sort(),
    resolved: baseline.filter((fp) => !after.has(fp)).sort(),
    unchanged: current.filter((fp) => before.has(fp)).sort(),
  };
}
