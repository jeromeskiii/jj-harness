// Terminal primitives: color conversion, SGR painting per color level, cell-width math, wrapping.
// Pure: no process access.

const ESC = '\x1b[';
export const RESET = `${ESC}0m`;
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

export const stripAnsi = (s) => String(s).replace(ANSI_RE, '');

// East Asian wide ranges that matter here (kanji, kana, fullwidth forms).
function isWide(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6)
  );
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export function graphemes(text) {
  const value = String(text);
  return /^[\x20-\x7e\n\t]*$/.test(value) ? [...value] : [...segmenter.segment(value)].map(x => x.segment);
}
export const graphemeWidth = ch => !ch || /^[\p{Mark}\p{Cf}\p{Cc}]+$/u.test(ch) ? 0 :
  isWide(ch.codePointAt(0)) || ch.codePointAt(0) >= 0x20000 && ch.codePointAt(0) <= 0x3fffd || /[\p{Emoji_Presentation}\uFE0F]/u.test(ch) ? 2 : 1;

export function cellWidth(text) {
  const raw = stripAnsi(text);
  return /^[ -~]*$/.test(raw) ? raw.length : graphemes(raw).reduce((n,c) => n + graphemeWidth(c), 0);
}

export const padEnd = (text, width) => text + ' '.repeat(Math.max(0, width - cellWidth(text)));
function prefix(text, width) {
  let result = '';
  for (const c of graphemes(text)) {
    width -= graphemeWidth(c);
    if (width < 0) break;
    result += c;
  }
  return result;
}
export function truncate(text, width, ellipsis = '…') {
  if (cellWidth(text) <= width) return text;
  const suffix = prefix(ellipsis, width);
  return prefix(text, width - cellWidth(suffix)) + suffix;
}

// Greedy word wrap on plain text; words longer than the width are hard-split.
export function wrap(text, width) {
  width = Math.max(1, width);
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      let w = word;
      while (cellWidth(w) > width) {
        if (line) {
          out.push(line);
          line = '';
        }
        const part = prefix(w, width);
        out.push(part || '?');
        w = w.slice((part || graphemes(w)[0]).length);
      }
      if (!line) line = w;
      else if (cellWidth(line) + 1 + cellWidth(w) <= width) line += ` ${w}`;
      else {
        out.push(line);
        line = w;
      }
    }
    out.push(line);
  }
  return out;
}

export function hexToRgb(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`bad hex color ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const CUBE = [0, 95, 135, 175, 215, 255];
const XTERM16 = [
  [0, 0, 0], [128, 0, 0], [0, 128, 0], [128, 128, 0], [0, 0, 128], [128, 0, 128], [0, 128, 128], [192, 192, 192],
  [128, 128, 128], [255, 0, 0], [0, 255, 0], [255, 255, 0], [0, 0, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255],
];
const dist = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

export function rgbToAnsi256([r, g, b]) {
  const near = (v) => CUBE.reduce((best, c, i) => (Math.abs(c - v) < Math.abs(CUBE[best] - v) ? i : best), 0);
  const ci = [near(r), near(g), near(b)];
  const cube = [CUBE[ci[0]], CUBE[ci[1]], CUBE[ci[2]]];
  const gray = Math.min(23, Math.max(0, Math.round((((r + g + b) / 3) - 8) / 10)));
  const grayV = 8 + gray * 10;
  return dist([r, g, b], [grayV, grayV, grayV]) < dist([r, g, b], cube)
    ? 232 + gray
    : 16 + 36 * ci[0] + 6 * ci[1] + ci[2];
}

export function rgbToAnsi16(rgb) {
  let best = 0;
  for (let i = 1; i < 16; i++) if (dist(rgb, XTERM16[i]) < dist(rgb, XTERM16[best])) best = i;
  return best;
}

export const COLOR_LEVELS = ['none', '16', '256', 'truecolor'];

function colorCode(token, level, isBg) {
  const base = isBg ? 48 : 38;
  if (level === 'truecolor') {
    const [r, g, b] = hexToRgb(token.truecolor);
    return `${base};2;${r};${g};${b}`;
  }
  if (level === '256') return `${base};5;${token.ansi256}`;
  const n = token.ansi16;
  if (n < 8) return String((isBg ? 40 : 30) + n);
  return String((isBg ? 100 : 90) + (n - 8));
}

// Returns paint(text, { fg, bg, bold, italic, dim }) where fg/bg are theme token objects.
// Token-level bold/italic (cmd, arg_placeholder) apply automatically; level 'none' emits plain text.
export function createPainter(level) {
  const bgCode = (token) => (level === 'none' || !token ? '' : `${ESC}${colorCode(token, level, true)}m`);
  function paint(text, o = {}) {
    if (level === 'none' || text === '') return text;
    const codes = [];
    if (o.bold || o.fg?.bold) codes.push('1');
    if (o.dim || o.fg?.dim) codes.push('2');
    if (o.italic || o.fg?.italic) codes.push('3');
    if (o.fg) codes.push(colorCode(o.fg, level, false));
    if (o.bg) codes.push(colorCode(o.bg, level, true));
    if (!codes.length) return text;
    return `${ESC}${codes.join(';')}m${text}${RESET}`;
  }
  return { paint, bgCode, level };
}

// Reference palette for CI. Terminal owners may customize these entries.
export function tokenHex(token, level) {
  if (level === 'truecolor') return token.truecolor;
  const n = level === '16' ? token.ansi16 : token.ansi256;
  const rgb = n < 16 ? XTERM16[n] : n >= 232 ? Array(3).fill(8 + 10 * (n - 232))
    : [36, 6, 1].map(divisor => CUBE[Math.floor((n - 16) / divisor) % 6]);
  return '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('');
}
