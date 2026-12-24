// Transport-agnostic Design Awareness contract. No harness imports.
import { createHash } from 'node:crypto';

export const RULE_IDS = Object.freeze([
  'raw-color',
  'spacing-scale',
  'font-family',
  'z-index-literal',
  'contrast',
  'overflow',
  'clip',
  'focus-order',
  'heading-order',
  'component-reuse',
  'primary-action-count',
  'gradient',
  'decorative-card',
]);

export const SEVERITIES = Object.freeze(['blocking', 'advisory']);
export const TIERS = Object.freeze(['fast', 'standard', 'deep']);
export const MODES = Object.freeze(['report', 'enforce']);
export const HARNESSES = Object.freeze(['jj-harness', 'codex', 'gemini', 'claude-code', 'opencode']);
export const REPORT_STATUSES = Object.freeze(['pass', 'blocked', 'error']);

export function deriveStatus(violations, evaluated, unresolved, error) {
  if (error || unresolved.length) return 'error';
  if (!evaluated.length) return 'error';
  return violations.some((v) => v.severity === 'blocking') ? 'blocked' : 'pass';
}

export function locationKey(violation) {
  if (violation.kind === 'source') return `${violation.file}\0${violation.symbol}`;
  return `${violation.route}\0${violation.viewport}\0${violation.selector}`;
}

export function fingerprint(violation) {
  const loc = locationKey(violation);
  return createHash('sha1')
    .update([violation.rule, loc, violation.value, String(violation.occurrence)].join('\0'))
    .digest('hex')
    .slice(0, 12);
}

export function isRuleId(value) {
  return RULE_IDS.includes(value);
}
