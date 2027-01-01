// Rendering core shared by every component: segment painting, boxes, badges, columns.
// Components reference semantic token NAMES only; this file is the single place they become SGR codes.
import { RESET, cellWidth, createPainter, padEnd, truncate, wrap } from './ansi.mjs';
import { glyphsFor } from './glyphs.mjs';
import { onBg } from './theme.mjs';

const FILL_FOR_VARIANT = { default: 'surface', focus: 'surface', alt: 'surface_alt', good: 'good', warn: 'warn', info: 'info', pending: 'pending' };
const BORDER_FOR_VARIANT = { default: 'border', focus: 'border_focus', alt: 'border', good: 'good', warn: 'warn', info: 'info', pending: 'pending', bad: 'bad' };

export function createCore(theme, caps) {
  const T = theme.tokens;
  const S = theme.style;
  const G = glyphsFor(caps);
  const painter = createPainter(caps.color);
  const colored = caps.color !== 'none';
  const W = caps.width;
  const upper = (s) => (S.title_case === 'upper' ? String(s).toUpperCase() : String(s));

  // seg: plain string or { t, fg, bold, italic, dim, muted, bg }. `fg`/`bg` are token NAMES.
  // `muted` means text_muted on the page background, but plain text on any filled surface
  // (muted text on rust/sage would fail contrast).
  function paintSeg(seg, bgName, defaultFg) {
    const s = typeof seg === 'string' ? { t: seg } : seg;
    const bg = s.bg ?? bgName ?? null;
    let fg = s.fg ?? defaultFg ?? (bg ? onBg(theme, bg) : 'text');
    if (s.muted && !bg) fg = 'text_muted';
    return painter.paint(s.t, { fg: T[fg], bg: bg ? T[bg] : null, bold: s.bold, italic: s.italic, dim: s.dim });
  }
  const segWidth = (segs) => segs.reduce((n, s) => n + cellWidth(typeof s === 'string' ? s : s.t), 0);

  // Trim segments so the row fits `width` (ellipsis on the segment that overflows).
  function fitSegs(segs, width) {
    const out = [];
    let used = 0;
    for (const seg of segs) {
      const s = typeof seg === 'string' ? { t: seg } : seg;
      const w = cellWidth(s.t);
      if (used + w <= width) {
        out.push(seg);
        used += w;
        continue;
      }
      const room = width - used;
      if (room > 0) out.push({ ...s, t: truncate(s.t, room, G.ellipsis) });
      break;
    }
    return out;
  }

  // One row of exactly `width` columns; leftover is painted with the row background.
  function row(segs, width, bgName = null, defaultFg) {
    const fitted = fitSegs(segs, width);
    const body = fitted.map((s) => paintSeg(s, bgName, defaultFg)).join('');
    const pad = ' '.repeat(Math.max(0, width - segWidth(fitted)));
    return body + (pad && bgName ? painter.paint(pad, { bg: T[bgName] }) : pad);
  }

  const tokenPaint = (text, fg, bg, extra = {}) => painter.paint(text, { fg: T[fg], bg: bg ? T[bg] : null, ...extra });
  const blank = (width, bgName = null) => row([], width, bgName);

  // --- badge / label pill -------------------------------------------------------------------
  // kind: default | good | info | pending (pill) | warn | bad (inverse caps label).
  function badgeSegs(text, kind = 'default', surroundBg = null) {
    const inverse = kind === 'warn' || kind === 'bad';
    const label = inverse ? String(text).toUpperCase() : String(text);
    if (!colored) return [{ t: inverse ? `[ ${label} ]` : `[${label}]` }];
    const bgName = kind === 'default' ? 'badge_bg' : kind;
    const fg = kind === 'default' ? 'badge_fg' : onBg(theme, kind);
    const [l, r] = G.pillEdges;
    const out = [];
    if (l) out.push({ t: l, fg: bgName, bg: surroundBg ?? undefined });
    out.push({ t: ` ${label} `, fg, bg: bgName, bold: inverse });
    if (r) out.push({ t: r, fg: bgName, bg: surroundBg ?? undefined });
    return out;
  }

  // --- boxes --------------------------------------------------------------------------------
  const isFilled = () => S.card === 'filled' && colored;
  const innerWidth = (width) => width - (isFilled() ? 4 : 6);

  // rows: [{ segs, bg? }]; title: seg array. Outline = bordered; filled = flat colour block.
  function box({ width = W, variant = 'default', title, rows = [], minRows = 0, halo = false }) {
    const lines = [];
    const padded = rows.slice();
    while (padded.length < minRows) padded.push({ segs: [] });
    if (isFilled()) {
      const fill = FILL_FOR_VARIANT[variant] ?? 'surface';
      const inner = width - 4;
      const put = (segs, bg, pre) => {
        if (pre !== undefined) return row([' ', ' '], 2, fill) + pre + row([], 2, fill);
        const strip = bg && bg !== fill;
        const mid = strip ? row(segs, inner, bg) : row(segs, inner, fill);
        return row([' ', ' '], 2, fill) + mid + row([], 2, fill);
      };
      lines.push(blank(width, fill));
      if (title) lines.push(put(title.map((s) => (typeof s === 'string' ? { t: upper(s), bold: true } : s)), null));
      for (const r of padded) lines.push(put(r.segs, r.bg, r.pre));
      lines.push(blank(width, fill));
      return lines;
    }
    const b = G.borders[S.border];
    const bc = BORDER_FOR_VARIANT[variant] ?? 'border';
    const paintB = (t) => tokenPaint(t, bc, null, { bold: variant === 'focus' && S.glow });
    const inner = width - 6;
    if (halo && S.glow && colored && G.halo) {
      lines.push(' '.repeat(2) + tokenPaint(G.halo.repeat(width - 4), 'border_focus', null, { dim: true }) + '  ');
    }
    const head = title
      ? paintB(b.tl + b.h) + ' ' + title.map((s) => paintSeg(s)).join('') + ' ' + paintB(b.h.repeat(Math.max(1, width - 5 - segWidth(title))) + b.tr)
      : paintB(b.tl + b.h.repeat(width - 2) + b.tr);
    lines.push(fixWidth(head, width));
    for (const r of padded) {
      const mid = r.pre !== undefined ? r.pre : r.bg ? row(r.segs, inner, r.bg) : row(r.segs, inner);
      lines.push(paintB(b.v) + '  ' + mid + '  ' + paintB(b.v));
    }
    lines.push(paintB(b.bl + b.h.repeat(width - 2) + b.br));
    if (halo && S.glow && colored && G.halo) {
      lines.push(' '.repeat(2) + tokenPaint(G.halo.repeat(width - 4), 'border_focus', null, { dim: true }) + '  ');
    }
    return lines;
  }

  // Titled top borders are built from parts; this guarantees the row is exactly `width` columns.
  function fixWidth(line, width) {
    const w = cellWidth(line);
    if (w === width) return line;
    if (w < width) return line + ' '.repeat(width - w);
    return line; // unreachable for sane titles; tests assert widths
  }

  // Wrapped body text -> rows.
  const textRows = (text, innerW, opts = {}) => {
    const src = Array.isArray(text) ? text : [text];
    return src.flatMap((t) => wrap(t, innerW)).map((line) => ({ segs: [{ t: line, ...opts }] }));
  };

  // Place blocks (arrays of equal-width lines) side by side; shorter blocks are padded with blanks.
  function columns(blocks, widths, gap = 2) {
    const height = Math.max(...blocks.map((b) => b.length));
    const out = [];
    for (let i = 0; i < height; i++) {
      out.push(blocks.map((b, k) => b[i] ?? ' '.repeat(widths[k])).join(' '.repeat(gap)));
    }
    return out;
  }

  // Whole-screen pass: paint the theme background under everything so themes look right on any terminal.
  function screen(lines) {
    if (!colored) return lines.map((l) => padEnd(l, W).trimEnd());
    const bg = painter.bgCode(T.bg);
    return lines.map((l) => {
      const fit = padEnd(l, W);
      return bg + fit.split(RESET).join(RESET + bg) + RESET;
    });
  }

  return { theme, caps, T, S, G, W, colored, painter, upper, paintSeg, segWidth, row, blank, tokenPaint, badgeSegs, box, innerWidth, isFilled, textRows, columns, screen, fitSegs };
}
