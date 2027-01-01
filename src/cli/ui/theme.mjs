// Theme discovery, validation, selection and contrast checking.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseToml, TomlError } from './toml.mjs';
import { ThemeError, validateTheme } from './tokens.mjs';
import { hexToRgb, tokenHex } from './ansi.mjs';

export { ThemeError };
export const DEFAULT_THEME = 'nexora';
export const BUILTIN_THEMES_DIR = fileURLToPath(new URL('../../../themes/', import.meta.url));

// Simple documented rule for "auto": phoenix when CLI_THEME_ALT=1, else nexora (both are dark-background themes).
export function resolveAuto(ui) {
  return ui.themeAlt === '1' ? 'phoenix' : DEFAULT_THEME;
}

// Priority: --theme flag > CLI_THEME env > theme.toml `active` > default (nexora). "auto" is resolved after.
export function selectThemeName({ flag, ui, fileActive }) {
  const candidates = [
    ['flag', flag],
    ['env', ui.theme],
    ['file', fileActive],
  ];
  for (const [source, value] of candidates) {
    if (value === undefined || value === null || String(value).trim() === '') continue;
    const v = String(value).trim().toLowerCase();
    return v === 'auto' ? { name: resolveAuto(ui), source: `${source}:auto` } : { name: v, source };
  }
  return { name: DEFAULT_THEME, source: 'default' };
}

export function themeConfigPaths(configPath) {
  if (!configPath) return { file: null, userThemesDir: null };
  const dir = dirname(configPath);
  return { file: join(dir, 'theme.toml'), userThemesDir: join(dir, 'themes') };
}

export function readThemeFile(file) {
  if (!file || !existsSync(file)) return {};
  let parsed;
  try {
    parsed = parseToml(readFileSync(file, 'utf8'), file);
  } catch (err) {
    if (err instanceof TomlError) throw new ThemeError(`invalid ${file}: ${err.message}`);
    throw err;
  }
  if (parsed.active !== undefined && typeof parsed.active !== 'string') throw new ThemeError(`invalid ${file}: active must be a string`);
  return { active: parsed.active };
}

export function writeActiveTheme(file, name) {
  if (!file) throw new ThemeError('theme config is disabled (--config none)');
  let text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const line = `active = "${name}"`;
  text = /^active\s*=.*$/m.test(text) ? text.replace(/^active\s*=.*$/m, line) : `${line}\n${text}`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
}

function loadOne(file) {
  let raw;
  try {
    raw = parseToml(readFileSync(file, 'utf8'), file);
  } catch (err) {
    if (err instanceof TomlError) throw new ThemeError(`invalid theme ${file}: ${err.message}`, { source: file });
    throw err;
  }
  const theme = validateTheme(raw, file);
  if (theme.name !== basename(file, '.toml')) {
    throw new ThemeError(`invalid theme ${file}: [meta] name "${theme.name}" must match the file name`, { source: file });
  }
  return theme;
}

// Every *.toml in the built-in dir and the user dir. A broken file does not hide the others:
// it is returned in `errors` and only throws when that theme is actually selected.
export function discoverThemes({ userThemesDir, builtinDir = BUILTIN_THEMES_DIR } = {}) {
  const themes = new Map();
  const errors = new Map();
  for (const dir of [builtinDir, userThemesDir]) {
    if (!dir || !existsSync(dir)) continue;
    for (const entry of readdirSync(dir).filter((f) => f.endsWith('.toml')).sort()) {
      const name = basename(entry, '.toml');
      try {
        themes.set(name, loadOne(join(dir, entry)));
        errors.delete(name);
      } catch (err) {
        if (!(err instanceof ThemeError)) throw err;
        errors.set(name, err);
        themes.delete(name);
      }
    }
  }
  return { themes, errors };
}

export function getTheme(name, discovered) {
  const theme = discovered.themes.get(name);
  if (theme) return theme;
  const err = discovered.errors.get(name);
  if (err) throw err;
  const known = [...new Set([...discovered.themes.keys(), ...discovered.errors.keys()])].join(', ');
  throw new ThemeError(`unknown theme "${name}" (available: ${known}, auto)`);
}

// --- contrast ---------------------------------------------------------------------------------

function channel(v) {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
export function luminance(hex) {
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
export function contrastRatio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// Readable foreground token name for text placed on `bgName`: whichever of text/text_inverse contrasts more.
export function onBg(theme, bgName) {
  const bg = theme.tokens[bgName].truecolor;
  return contrastRatio(theme.tokens.text.truecolor, bg) >= contrastRatio(theme.tokens.text_inverse.truecolor, bg)
    ? 'text'
    : 'text_inverse';
}

export const BODY_MIN = 4.5;
// Every foreground/background pair components actually draw. `min` is the WCAG threshold for its class.
export function contrastPairs(theme) {
  const { tokens: t, style: s } = theme;
  const pairs = [];
  const add = (label, fg, bg, min = BODY_MIN) => pairs.push({ label, fg, bg, min });
  const bodyFg = (bg) => onBg(theme, bg);
  for (const bg of ['bg', 'surface', 'surface_alt', 'good', 'warn', 'info', s.window_body_bg, s.window_chrome_bg, s.status_bg]) {
    add(`${bodyFg(bg)} on ${bg}`, bodyFg(bg), bg);
  }
  add('text_muted on bg', 'text_muted', 'bg');
  add('text_muted on window_body', 'text_muted', s.window_body_bg);
  add('accent on bg', 'accent', 'bg');
  add('accent on window_body', 'accent', s.window_body_bg);
  for (const fg of ['cmd', 'subcmd', 'arg_good', 'arg_bad', 'arg_placeholder']) add(`${fg} on window_body`, fg, s.window_body_bg);
  add('badge_fg on badge_bg', 'badge_fg', 'badge_bg');
  for (const bg of ['good', 'warn', 'info', 'pending']) add(`${bodyFg(bg)} on ${bg} (badge)`, bodyFg(bg), bg);
  add('error badge', bodyFg('bad'), 'bad');
  add('selected row', bodyFg('accent'), 'accent');
  add('callout', 'text_inverse', 'accent');
  for (const fg of ['good','bad','info','warn','pending']) add(fg + ' on bg', fg, 'bg');
  if (s.card === 'filled') for (const bg of ['surface', 'surface_alt']) add(`${bodyFg(bg)} on ${bg} (card)`, bodyFg(bg), bg);
  return ['truecolor', '256', '16'].flatMap(level => pairs.map(p => {
    const ratio = contrastRatio(tokenHex(t[p.fg], level), tokenHex(t[p.bg], level));
    return { ...p, level, label: level + ' ' + p.label, ratio, ok: ratio >= p.min };
  }));
}
