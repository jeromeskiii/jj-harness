// Terminal capability detection. Pure: takes the plain object from readUiEnv plus stream facts.
//
// Color level precedence (documented in docs/cli-design-system.md):
//   1. FORCE_COLOR: 0/false -> none; 1/true/"" -> 16; 2 -> 256; 3 -> truecolor (beats NO_COLOR, it is explicit)
//   2. NO_COLOR set to any non-empty value -> none
//   3. not a TTY, or TERM=dumb -> none
//   4. COLORTERM=truecolor|24bit, WT_SESSION, or a known truecolor TERM_PROGRAM -> truecolor
//   5. TERM contains "256color" -> 256
//   6. otherwise 16

const TRUECOLOR_PROGRAMS = new Set(['iTerm.app', 'vscode', 'WezTerm', 'ghostty', 'Hyper', 'Apple_Terminal-never']);

export function detectColorLevel(ui, { isTTY = false } = {}) {
  const force = ui.forceColor;
  if (force !== undefined) {
    if (force === '0' || force.toLowerCase() === 'false') return 'none';
    if (force === '2') return '256';
    if (force === '3') return 'truecolor';
    return '16';
  }
  if (ui.noColor !== undefined && ui.noColor !== '') return 'none';
  if (!isTTY || ui.term === 'dumb') return 'none';
  const ct = (ui.colorterm ?? '').toLowerCase();
  if (ct === 'truecolor' || ct === '24bit' || ui.wtSession || TRUECOLOR_PROGRAMS.has(ui.termProgram)) return 'truecolor';
  if ((ui.term ?? '').includes('256color')) return '256';
  return '16';
}

export function detectUnicode(ui, { platform = 'linux' } = {}) {
  if (ui.ascii && ui.ascii !== '0') return false;
  if (ui.term === 'linux' || ui.term === 'dumb') return false;
  if (ui.lang !== undefined && ui.lang !== '') return /utf-?8/i.test(ui.lang);
  if (platform === 'win32') return Boolean(ui.wtSession || ui.termProgram);
  return true;
}

export const MAX_WIDTH = 100;
export const COMPACT_BELOW = 70;

// `width` (from --width) beats the stream's columns; both are clamped to [30, 100].
export function detectCaps(ui, { isTTY = false, columns, width, platform = 'linux' } = {}) {
  const raw = Number.isInteger(width) ? width : Number.isInteger(columns) && columns > 0 ? columns : 80;
  const w = Math.max(30, Math.min(MAX_WIDTH, raw));
  const unicode = detectUnicode(ui, { platform });
  return {
    color: detectColorLevel(ui, { isTTY }),
    unicode,
    nerd: unicode && ui.nerdFont === '1',
    width: w,
    compact: w < COMPACT_BELOW,
    // Nothing in this module animates; callers that do must check this. Off for non-TTY or reduced motion.
    motion: Boolean(isTTY) && !(ui.reduceMotion && ui.reduceMotion !== '0'),
  };
}
