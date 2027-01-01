// The shared token schema. Every theme file must define every token below; components only ever
// reference these semantic names, never raw colors. Each token holds { truecolor, ansi256, ansi16 }
// so output degrades gracefully, plus optional bold / italic / dim text attributes.

export const TOKEN_NAMES = Object.freeze([
  'bg', 'surface', 'surface_alt', 'border', 'border_focus',
  'text', 'text_muted', 'text_inverse',
  'accent', 'accent_alt',
  'good', 'bad', 'warn', 'info', 'pending',
  'cmd', 'subcmd', 'arg_good', 'arg_bad', 'arg_placeholder',
  'badge_bg', 'badge_fg',
  'dot_red', 'dot_yellow', 'dot_green',
]);

// Layout/shape knobs a theme may set. Every key is optional; defaults give a plain outlined look, so a
// third theme can be just a token table. Values that name a token are checked against TOKEN_NAMES.
export const STYLE_SCHEMA = Object.freeze({
  border: { values: ['rounded', 'square', 'heavy'], default: 'rounded' },
  card: { values: ['outline', 'filled'], default: 'outline' },
  banner: { values: ['outline', 'block'], default: 'outline' },
  gauge: { values: ['thin', 'block'], default: 'thin' },
  gauge_readout: { values: ['percent', 'bracket'], default: 'percent' },
  gauge_letters: { type: 'boolean', default: false },
  callout: { values: ['box', 'strip'], default: 'box' },
  callout_label: { type: 'string', default: 'NOTE' },
  timeline: { values: ['dots', 'squares'], default: 'dots' },
  step_numeral: { values: ['pill', 'big'], default: 'pill' },
  status: { values: ['bar', 'spec'], default: 'bar' },
  separator: { values: ['rule', 'hazard', 'none'], default: 'rule' },
  title_case: { values: ['keep', 'upper'], default: 'keep' },
  glow: { type: 'boolean', default: false },
  window_chrome_bg: { token: true, default: 'surface_alt' },
  window_body_bg: { token: true, default: 'surface' },
  status_bg: { token: true, default: 'surface_alt' },
});

export class ThemeError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ThemeError';
    Object.assign(this, details);
  }
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Turns parsed TOML into a theme, or throws one ThemeError listing every problem (missing tokens first).
export function validateTheme(raw, source = 'theme') {
  const problems = [];
  const meta = isObject(raw?.meta) ? raw.meta : {};
  const name = typeof meta.name === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(meta.name) ? meta.name : null;
  if (!name) problems.push('[meta] name is required (lowercase letters, digits, - or _)');

  const rawTokens = isObject(raw?.tokens) ? raw.tokens : {};
  const missing = TOKEN_NAMES.filter((t) => rawTokens[t] === undefined);
  if (missing.length) problems.unshift(`missing tokens: ${missing.join(', ')}`);
  for (const key of Object.keys(rawTokens)) {
    if (!TOKEN_NAMES.includes(key)) problems.push(`unknown token "${key}"`);
  }

  const tokens = {};
  for (const tname of TOKEN_NAMES) {
    const t = rawTokens[tname];
    if (t === undefined) continue;
    if (!isObject(t)) {
      problems.push(`token ${tname}: expected { truecolor, ansi256, ansi16 }`);
      continue;
    }
    const bad = [];
    if (typeof t.truecolor !== 'string' || !HEX.test(t.truecolor)) bad.push('truecolor must be "#RRGGBB"');
    if (!Number.isInteger(t.ansi256) || t.ansi256 < 0 || t.ansi256 > 255) bad.push('ansi256 must be an integer 0-255');
    if (!Number.isInteger(t.ansi16) || t.ansi16 < 0 || t.ansi16 > 15) bad.push('ansi16 must be an integer 0-15');
    for (const attr of ['bold', 'italic', 'dim']) {
      if (t[attr] !== undefined && typeof t[attr] !== 'boolean') bad.push(`${attr} must be true or false`);
    }
    for (const key of Object.keys(t)) {
      if (!['truecolor', 'ansi256', 'ansi16', 'bold', 'italic', 'dim'].includes(key)) bad.push(`unknown field ${key}`);
    }
    if (bad.length) problems.push(`token ${tname}: ${bad.join('; ')}`);
    else tokens[tname] = { ...t };
  }

  const rawStyle = isObject(raw?.style) ? raw.style : {};
  const style = {};
  for (const [key, spec] of Object.entries(STYLE_SCHEMA)) {
    const v = rawStyle[key] ?? spec.default;
    if (spec.values && !spec.values.includes(v)) problems.push(`style.${key} must be one of ${spec.values.join('|')}, got ${JSON.stringify(v)}`);
    else if (spec.type && typeof v !== spec.type) problems.push(`style.${key} must be a ${spec.type}`);
    else if (spec.token && !TOKEN_NAMES.includes(v)) problems.push(`style.${key} must name a token, got ${JSON.stringify(v)}`);
    style[key] = v;
  }
  for (const key of Object.keys(rawStyle)) {
    if (!(key in STYLE_SCHEMA)) problems.push(`unknown style key "${key}"`);
  }

  if (problems.length) {
    throw new ThemeError(`invalid theme ${source}: ${problems.join('; ')}`, { source, problems, missing });
  }
  return { name, description: typeof meta.description === 'string' ? meta.description : '', tokens, style, source };
}
