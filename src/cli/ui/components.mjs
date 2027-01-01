// The shared component library. One implementation per component; themes change the look through
// tokens (colors) and style knobs (shape), never through per-theme branches keyed on a theme name.
import { cellWidth, wrap } from './ansi.mjs';
import { bigText } from './font.mjs';
import { createCore } from './render-core.mjs';

const GAUGE_LETTERS = ['A', 'D', 'S', 'R'];
const hazardLine = (glyph, width) => (glyph.repeat(4) + ' ').repeat(Math.ceil(width / 5)).slice(0, width);
const pct = (v, max) => (max > 0 ? Math.max(0, Math.min(1, v / max)) : 0);

// "git bisect good <commit>" -> cmd / subcmd / args. A leading "!" marks a bad argument, <x> a placeholder.
export function parseCommand(input) {
  const words = String(input).trim().split(/\s+/);
  const cmd = words.shift() ?? '';
  const sub = [];
  while (words.length && !/^[-<!]/.test(words[0]) && sub.length < 1) sub.push(words.shift());
  return { cmd, sub: sub.join(' '), args: words };
}

export function createRenderer(theme, caps) {
  const core = createCore(theme, caps);
  const { G, S, W, colored, row, box, badgeSegs, innerWidth, isFilled, textRows, paintSeg, T } = core;
  const innerOf = (width) => innerWidth(width);

  // ---- Badge(text, kind) ---------------------------------------------------------------------
  const badge = (text, kind = 'default') => badgeSegs(text, kind).map((s) => paintSeg(s)).join('');

  // ---- command line segments (CommandBlock / Step) -------------------------------------------
  function commandSegs({ cmd, sub, args = [] }) {
    const segs = [{ t: `${G.prompt} `, fg: 'text_muted' }, { t: cmd, fg: 'cmd' }];
    if (sub) segs.push(' ', { t: sub, fg: 'subcmd' });
    for (const a of args) {
      const item = typeof a === 'string' ? { text: a } : a;
      let kind = item.kind;
      let text = item.text;
      if (!kind) {
        if (text.startsWith('!')) {
          kind = 'bad';
          text = text.slice(1);
        } else kind = /^<.*>$/.test(text) ? 'placeholder' : 'good';
      }
      segs.push(' ', { t: text, fg: { good: 'arg_good', bad: 'arg_bad', placeholder: 'arg_placeholder' }[kind] });
    }
    return segs;
  }
  const toCommand = (c) => (typeof c === 'string' ? parseCommand(c) : c);

  function commandRows(segments, width) {
    const rows = [[]];
    for (const segment of segments) {
      if (segment === ' ') continue;
      for (const t of wrap(segment.t.trim(), width)) {
        if (core.segWidth(rows.at(-1)) + 1 + cellWidth(t) > width && rows.at(-1).length) rows.push([]);
        if (rows.at(-1).length) rows.at(-1).push(' ');
        rows.at(-1).push({ ...segment, t });
      }
    }
    return rows;
  }

  // ---- Banner(title, subtitle, tag) ----------------------------------------------------------
  function banner({ title, subtitle, tag, width = W }) {
    const inner = innerOf(width);
    const tagSegs = tag ? badgeSegs(tag, 'default', isFilled() ? 'surface' : null) : [];
    const tagW = core.segWidth(tagSegs);
    const big = S.banner === 'block' && caps.unicode ? bigText(title) : null;
    const rows = [];
    if (big && core.segWidth([big[0]]) + (tagW ? tagW + 2 : 0) <= inner) {
      const gap = inner - cellWidth(big[0]) - tagW;
      rows.push({ segs: [{ t: big[0], bold: true }, ' '.repeat(gap), ...tagSegs] });
      rows.push({ segs: [{ t: big[1], bold: true }] });
    } else {
      const head = core.upper(title);
      const gap = Math.max(1, inner - cellWidth(head) - tagW);
      rows.push({ segs: [{ t: head, fg: isFilled() ? undefined : 'accent', bold: true }, ' '.repeat(gap), ...tagSegs] });
    }
    if (subtitle) rows.push(...textRows(subtitle, inner, { muted: true }));
    return box({ width, variant: 'focus', rows, halo: true });
  }

  // ---- Card(title, body, variant) ------------------------------------------------------------
  function card({ title, body, variant = 'default', width = W, minRows = 0 }) {
    const inner = innerOf(width);
    const titleSegs = title ? [{ t: isFilled() ? title : title, bold: true }] : undefined;
    return box({ width, variant, title: titleSegs, rows: textRows(body ?? '', inner), minRows });
  }

  // ---- CommandBlock(cmd, args): a mini terminal window ---------------------------------------
  function commandBlock({ cmd, args, title = 'terminal', width = W }) {
    const b = G.borders[S.border];
    const bc = 'border';
    const inner = width - 2;
    const pb = (t) => core.tokenPaint(t, bc, null);
    const chromeBg = S.window_chrome_bg;
    const bodyBg = S.window_body_bg;
    const dots = [{ t: '  ' }, { t: G.dot, fg: 'dot_red' }, ' ', { t: G.dot, fg: 'dot_yellow' }, ' ', { t: G.dot, fg: 'dot_green' }, { t: `  ${title}`, muted: true }];
    const command = commandSegs(toCommand(args === undefined && typeof cmd !== 'string' ? cmd : { ...toCommand(cmd), args: args ?? toCommand(cmd).args }));
    const line = (segs, bg) => pb(b.v) + row(segs, inner, bg) + pb(b.v);
    return [
      pb(b.tl + b.h.repeat(inner) + b.tr),
      line(dots, chromeBg),
      line([], bodyBg),
      ...commandRows(command, inner - 2).map(parts => line(['  ', ...parts], bodyBg)),
      line([], bodyBg),
      pb(b.bl + b.h.repeat(inner) + b.br),
    ];
  }

  // ---- Step(n, title, cmd, description) ------------------------------------------------------
  function step({ n, title, cmd, description, variant = 'default', width = W, minRows = 0 }) {
    const inner = innerOf(width);
    const rows = [];
    const numeral = S.step_numeral === 'big' && caps.unicode ? bigText(String(n).padStart(2, '0')) : null;
    const t = { t: core.upper(title), bold: true };
    if (numeral) {
      rows.push({ segs: [{ t: numeral[0], fg: isFilled() ? undefined : 'accent', bold: true }, '  ', t] });
      rows.push({ segs: [{ t: numeral[1], fg: isFilled() ? undefined : 'accent', bold: true }] });
    } else {
      rows.push({ segs: [...badgeSegs(String(n), 'default', isFilled() ? (variant === 'alt' ? 'surface_alt' : 'surface') : null), '  ', t] });
    }
    rows.push({ segs: [] });
    const command = commandSegs(toCommand(cmd));
    const compact = core.segWidth(command) > inner;
    if (compact) command.shift();
    for (const segs of commandRows(command, inner)) rows.push({ segs, bg: S.window_body_bg });
    rows.push({ segs: [] });
    rows.push(...textRows(description, inner, {}));
    return box({ width, variant, rows, minRows });
  }

  // ---- Timeline(nodes) -----------------------------------------------------------------------
  // nodes: [{ label, state: good|bad|pending|info }]. Commit-graph dots joined by connectors.
  function timeline({ nodes, width = W }) {
    const labelW = Math.max(3, ...nodes.map((n) => cellWidth(n.label)));
    const gap = caps.compact ? 3 : 5;
    const perRow = Math.max(1, Math.floor((width + gap) / (labelW + gap)));
    const dotFor = n => ({ good: '+', bad: 'x', info: 'i', pending: '?' }[n.state] ?? '-');
    const center = (text, w) => {
      const left = Math.floor((w - cellWidth(text)) / 2);
      return ' '.repeat(left) + text + ' '.repeat(w - cellWidth(text) - left);
    };
    const lines = [];
    for (let i = 0; i < nodes.length; i += perRow) {
      const chunk = nodes.slice(i, i + perRow);
      const top = [];
      const bottom = [];
      chunk.forEach((n, k) => {
        const last = k === chunk.length - 1 && i + k === nodes.length - 1;
        top.push({ t: center(dotFor(n), labelW), fg: n.state, bold: true });
        bottom.push({ t: center(n.label, labelW), fg: last ? n.state : undefined, muted: !last, bold: last });
        if (k < chunk.length - 1 || i + k < nodes.length - 1) {
          const next = nodes[i + k + 1];
          const conn = G.connector.repeat(gap - 1) + G.arrow;
          top.push({ t: conn, fg: next?.state === 'pending' ? 'pending' : 'border' });
          bottom.push(' '.repeat(gap));
        }
      });
      lines.push(row(top, width), row(bottom, width));
      if (i + perRow < nodes.length) lines.push(row([], width));
    }
    return lines;
  }

  // ---- Gauge(label, value, max) --------------------------------------------------------------
  function gauge({ label, value, max, kind = 'accent', index = 0, labelWidth = 18, width = W }) {
    const [on, off] = G.gauge[S.gauge];
    const letter = S.gauge_letters && width >= 40 ? [{ t: `${GAUGE_LETTERS[index % GAUGE_LETTERS.length]} `, fg: 'accent', bold: true }] : [];
    const name = core.upper(label);
    const readout = S.gauge_readout === 'bracket' ? `[ ${value} ]` : `${Math.round(pct(value, max) * 100)}%`.padStart(4);
    const fixed = core.segWidth(letter) + labelWidth + 1 + cellWidth(readout) + 1;
    const barW = Math.max(0, width - fixed);
    const filled = Math.round(pct(value, max) * barW);
    const bar = [{ t: on.repeat(filled), fg: kind }, { t: off.repeat(barW - filled), fg: 'border' }];
    const nameSeg = { t: name.padEnd(labelWidth).slice(0, labelWidth), bold: S.gauge_readout === 'bracket' };
    const readSeg = { t: readout, bold: S.gauge_readout === 'bracket', fg: S.gauge_readout === 'bracket' ? 'accent' : undefined };
    return S.gauge_readout === 'bracket'
      ? row([...letter, nameSeg, ' ', readSeg, ' ', ...bar], width)
      : row([...letter, nameSeg, ' ', ...bar, ' ', readSeg], width);
  }
  function gaugeRow({ gauges, width = W }) {
    const labelWidth = Math.min(22, Math.max(...gauges.map((g) => cellWidth(g.label))) + 1);
    return gauges.map((g, index) => gauge({ ...g, index, labelWidth, width }));
  }

  // ---- Callout(label, text) ------------------------------------------------------------------
  function callout({ label, text, width = W }) {
    const name = label ?? S.callout_label;
    if (S.callout === 'strip') {
      const hazardRow = () => row([{ t: hazardLine(G.hazard, width), fg: 'warn' }], width);
      const lead = badgeSegs(name, 'warn');
      const leadW = core.segWidth(lead) + 1;
      const [first, ...rest] = wrap(text, width - leadW - 2);
      const lines = [hazardRow(), row([' ', ...lead, ' ', first ?? ''], width)];
      for (const r of rest) lines.push(row([' '.repeat(leadW + 1), r], width));
      lines.push(row([' ', { t: G.kanji, fg: 'accent', bold: true }, '  ', { t: G.barcode, muted: true }], width), hazardRow());
      return lines;
    }
    const pill = [{ t: ` ${core.upper(name)} `, fg: 'text_inverse', bg: 'accent', bold: true }];
    const plain = colored ? pill : [{ t: `[ ${core.upper(name)} ]` }];
    return box({ width, variant: 'focus', title: plain, rows: textRows(text, innerOf(width)) });
  }

  // ---- StatusBar(left, center, right) --------------------------------------------------------
  function statusBar({ left, center, right, width = W }) {
    const spec = S.status === 'spec';
    const sep = spec ? ' / ' : ` ${G.sep} `;
    const bg = S.status_bg;
    const middle = [left, center, right].filter(Boolean).join(sep);
    let segs;
    if (spec) {
      const hash = `#${T.accent.truecolor.slice(1)}`;
      const phases = G.phases.join(' ');
      const full = [' ', { t: hash, bold: true }, '  ', G.barcode, '  ', middle];
      const tail = [' ', phases, ' '];
      const room = width - core.segWidth(full) - core.segWidth(tail);
      segs = room >= 0 ? [...full, ' '.repeat(room), ...tail] : [' ', { t: hash, bold: true }, '  ', middle];
    } else {
      segs = [' ', { t: left ?? '', bold: true }, ...(center ? [sep, center] : []), ...(right ? [sep, right] : [])];
    }
    const out = [row(segs, width, colored ? bg : null)];
    return colored ? out : [G.rule.repeat(width), ...out];
  }

  // ---- Separator -----------------------------------------------------------------------------
  function separator({ width = W } = {}) {
    if (S.separator === 'none') return [row([], width)];
    if (S.separator === 'hazard') return [row([{ t: hazardLine(G.hazard, width), fg: 'warn' }], width)];
    return [row([{ t: G.rule.repeat(width), fg: 'border' }], width)];
  }

  return { core, badge, banner, card, commandBlock, step, timeline, gauge, gaugeRow, callout, statusBar, separator, screen: core.screen, caps, theme };
}
