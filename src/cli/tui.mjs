import { readUiEnv, resolveConfigPath } from '../runtime/config.mjs';
import { context } from './ui/commands.mjs';
import { getTheme } from './ui/theme.mjs';
import { themedFrame } from './ui/frame.mjs';
// Full-screen terminal UI for jjh chat. Zero dependencies: raw ANSI on the alternate screen.
// The view is a pure reducer over session events (`ingestEvent`), so rendering and keys can be tested
// without a terminal. Live tokens arrive through the runtime `onStreamDelta` observer, never the log.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRuntime } from '../runtime/wire.mjs';
import { deriveMessages, validateReplay } from '../session/derive.mjs';
import { formatTodoLines, formatTodoSummary, summarizeTodos } from '../session/todos.mjs';
import { approvalPreview } from './approval-preview.mjs';
import { runLand } from './land.mjs';
import { resolveCustomCommand } from '../runtime/commands.mjs';
import {
  AttachmentError,
  formatAttachmentLabel,
  loadImageAttachments,
  tryLoadLoneImagePath,
} from '../runtime/attachments.mjs';
import {
  appendMemoryFact,
  listMemorySources,
  resolveWritableMemoryTarget,
} from '../runtime/memory.mjs';
import { estimateCostUsd, formatUsd, resolveModelPricing } from '../runtime/cost.mjs';

export { estimateCostUsd };

const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

const ESC = '\x1b[';
const RESET = `${ESC}0m`;
const paint = (code, text) => `${ESC}${code}m${text}${RESET}`;
const BOLD = '1';
const DIM = '2';
const INVERSE = '7';
const RED = '31';
const GREEN = '32';
const YELLOW = '33';
const MAGENTA = '35';
const CYAN = '36';
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// CURSED + hand art sprite from assets/logo.png (44x32 pixels -> 16 half-block ANSI rows).
const MASCOT_PALETTE = {
  '.': null,
  D: '120;28;26',
  R: '226;74;66',
  G: '150;150;150',
  W: '240;240;240',
};
const MASCOT_GRID = [
  '......GWWWG.WG.GWGWWWG.GWWWGGWWWWGWWWW......',
  '.....WWG.WW.WG.GWGW..GWWG..WGW...GWG.WW.....',
  '.....GW.....WG.GWGW..GWWW...GW...GWG..W.....',
  '.....WW.....WG.GWGWWWW..WWWGGWWWWGWG..W.....',
  '.....WW.....WG.GWGW.WW.....WGW...GWG..W.....',
  '.....GWG.WW.WG.GWGW..WGWG..WGW...GWG.WG.....',
  '......GWWWG..WWWGGW..GW.WWWGGWWWWGWWWW......',
  '............................................',
  'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
  'D..........WW.......GGWG..........G........D',
  'D..........GWWWWGG.G.GG.WGG.G......G.......D',
  'D............GGWGGWWWGWWG...G.......G.GG...D',
  'D....G.........WW..GWWWGWG..W......GGG.W...D',
  'D...GW..GWGGG..GG..GWWWGWW.GG.....GWG..W...D',
  'D..GWGWWGWWW.G.WWGWGGW.WWGWGG.....GW..GG...D',
  'D....WWWWWWWW..GWGGWWGGWWWGG.....WGW.GGGG..D',
  'D.G..GW...WGW..GWGGGG.WWGWGGG..GWGWWWGGGGG.D',
  'D.G.GW....WWG....WGW..GWWGW..G.WWWWWWWWGW..D',
  'D.........WWG.....GW.G.WWGG.....WWW...GG..GD',
  'D.........WGGWWG.GW..WWWWGWG.GWWWWW........D',
  'D........GGWWGWW.GWWWG..WWWWGGWWGGGG.......D',
  'D.........WG..WW.WW..WWW.W.GGGWW...WGG.....D',
  'D...........G.WGGWWWW..GW..G..WWW...GW.....D',
  'D..........GGGG.GW....WGGGGG.GWWG.GGWGW....D',
  '.............GG.WG........GGWWWWWWGG.GG....D',
  'D.........GGGGGGW........GGWWWG.....G......D',
  'D.........WWGGGW........G.W.WW..G..........D',
  'D........GW.GWWW.......GG.WWGGGWGGG.G......D',
  'D......GG.G.GWWG......GG.GGG...GWG.G.......D',
  'D......W....WG.......WWWGGG.G...G..........D',
  '.....................G.G..GW...............D',
  'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
];

export function renderMascot() {
  const rows = [];
  for (let y = 0; y < MASCOT_GRID.length; y += 2) {
    const topRow = MASCOT_GRID[y];
    const botRow = MASCOT_GRID[y + 1] ?? '.'.repeat(topRow.length);
    let line = '';
    for (let x = 0; x < topRow.length; x++) {
      const top = MASCOT_PALETTE[topRow[x]];
      const bot = MASCOT_PALETTE[botRow[x]];
      if (!top && !bot) {
        line += ' ';
      } else if (top && bot) {
        line += `${ESC}38;2;${top};48;2;${bot}m▀${RESET}`;
      } else if (top) {
        line += `${ESC}38;2;${top}m▀${RESET}`;
      } else {
        line += `${ESC}38;2;${bot}m▄${RESET}`;
      }
    }
    rows.push(line);
  }
  return rows;
}

function renderWelcomeLines({ width, version, providerLabel, sessionLabel }) {
  const sprite = renderMascot();
  const spriteWidth = MASCOT_GRID[0].length;
  const infoWidth = Math.max(10, width - spriteWidth - 6);
  const orange = `${ESC}1;38;2;255;86;0m`;
  const info = [
    '',
    '',
    `${orange}jj-harness${RESET} ${paint(DIM, `v${version}`)}`,
    paint(DIM, truncate(providerLabel || 'confined Jujutsu coding harness', infoWidth)),
    sessionLabel ? paint(DIM, truncate(sessionLabel, infoWidth)) : '',
    paint(BOLD, 'Describe a task below'),
    paint(DIM, truncate('Enter sends · Shift+Enter newline', infoWidth)),
    paint(DIM, truncate('@file picker · / commands · /help', infoWidth)),
    paint(DIM, truncate('Ctrl+O tools · Ctrl+R thinking · Ctrl+T todos', infoWidth)),
    paint(DIM, truncate('Ctrl+C abort/exit', infoWidth)),
    '',
    '',
  ];
  const infoOffset = Math.max(0, Math.floor((sprite.length - info.length) / 2));
  return sprite.map((art, i) => `  ${art}   ${info[i - infoOffset] ?? ''}`);
}

const FAILED_STOP_REASONS = new Set([
  'verify_failed_budget',
  'verify_failed_rolled_back',
  'max_steps',
  'max_steps_rolled_back',
  'max_cost',
  'max_cost_rolled_back',
  'length',
  'llm_error',
  'before_step_error',
]);

const HELP_LINES = [
  'commands: /help  /attach <file>  /remember [-g] <fact>  /memory  /todos [clear|toggle]  /status  /diff  /undo  /land [bookmark]  /commands  /model [id]  /compact  /expand  /thinking  /mcp  /session  /clear  /exit',
  'keys: Enter send/queue  ·  Shift/Alt+Enter newline  ·  Tab complete (@file, /cmds)  ·  Ctrl+O toggle tools  ·  Ctrl+R toggle thinking  ·  Ctrl+T toggle todos  ·  PgUp/PgDn/Wheel scroll  ·  Up/Down history  ·  Ctrl+C abort/exit  ·  Ctrl+D exit',
];

export const SLASH_COMMANDS = [
  { name: '/help', desc: 'show commands and keys' },
  { name: '/attach', desc: 'attach an image to the next prompt' },
  { name: '/remember', desc: 'append a dated fact to memory (-g for global)' },
  { name: '/memory', desc: 'show global and project memory files' },
  { name: '/todos', desc: 'show, toggle, or clear checklist' },
  { name: '/status', desc: 'jj status' },
  { name: '/diff', desc: 'jj diff [args]' },
  { name: '/undo', desc: 'jj undo last operation' },
  { name: '/land', desc: 'describe, checkpoint, plan, and push' },
  { name: '/commands', desc: 'list custom commands (.jjh/commands)' },
  { name: '/model', desc: 'show or switch model' },
  { name: '/compact', desc: 'compact the conversation now' },
  { name: '/expand', desc: 'toggle expanded tool output' },
  { name: '/thinking', desc: 'toggle reasoning/thinking blocks' },
  { name: '/mcp', desc: 'list MCP servers and their tools' },
  { name: '/session', desc: 'show session log path' },
  { name: '/clear', desc: 'clear the transcript' },
  { name: '/exit', desc: 'save and exit' },
];

// ---------- pure text helpers ----------

const OSC_SEQ = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g;
const STR_SEQ = /\x1b[P^_X][\s\S]*?(?:\x1b\\|$)/g;
const CSI_SEQ = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ESC_SEQ = /\x1b[@-Z\\-_]/g;
const CTRL_MULTI = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const CTRL_SINGLE = /[\x00-\x1f\x7f-\x9f]/g;

// Strip terminal escape sequences and unsafe control characters from untrusted text before drawing.
export function sanitizeTerminalText(text, { singleLine = false } = {}) {
  let out = String(text ?? '')
    .replace(OSC_SEQ, '')
    .replace(STR_SEQ, '')
    .replace(CSI_SEQ, '')
    .replace(ESC_SEQ, '')
    .replace(/\x1b/g, '');
  if (singleLine) {
    out = out.replace(/[\r\n\t]+/g, ' ').replace(CTRL_SINGLE, '');
  } else {
    out = out.replace(/\r\n?/g, '\n').replace(CTRL_MULTI, '');
  }
  return out;
}

const ZERO_WIDTH_RE = /[\p{Mn}\p{Me}\p{Cf}]/u;
const TAB_WIDTH = 4;

function isWideCodePoint(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0x309f) ||
    (cp >= 0x30a0 && cp <= 0x30ff) ||
    (cp >= 0x3100 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f000 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd) ||
    (cp >= 0x231a && cp <= 0x231b) ||
    (cp >= 0x23e9 && cp <= 0x23f3) ||
    (cp >= 0x25fd && cp <= 0x25fe) ||
    (cp >= 0x2614 && cp <= 0x2615) ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f || cp === 0x2693 || cp === 0x26a1 ||
    (cp >= 0x26aa && cp <= 0x26ab) ||
    (cp >= 0x26bd && cp <= 0x26be) ||
    (cp >= 0x26c4 && cp <= 0x26c5) ||
    cp === 0x26ce || cp === 0x26d4 || cp === 0x26ea ||
    (cp >= 0x26f2 && cp <= 0x26f3) ||
    cp === 0x26f5 || cp === 0x26fa || cp === 0x26fd ||
    cp === 0x2705 || (cp >= 0x270a && cp <= 0x270b) ||
    cp === 0x2728 || cp === 0x274c || cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) || cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) || cp === 0x27b0 || cp === 0x27bf ||
    (cp >= 0x2b1b && cp <= 0x2b1c) || cp === 0x2b50 || cp === 0x2b55
  );
}

export function charWidth(ch) {
  if (!ch) return 0;
  const cp = ch.codePointAt(0);
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return 0;
  if (cp >= 0x1160 && cp <= 0x11ff) return 0;
  if ((cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)) return 0;
  if (ZERO_WIDTH_RE.test(ch)) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

export function expandTabs(text, tabWidth = TAB_WIDTH) {
  const step = Math.max(1, tabWidth);
  let out = '';
  let col = 0;
  for (const ch of String(text ?? '')) {
    if (ch === '\n') {
      out += ch;
      col = 0;
    } else if (ch === '\t') {
      const spaces = step - (col % step);
      out += ' '.repeat(spaces);
      col += spaces;
    } else {
      out += ch;
      col += charWidth(ch);
    }
  }
  return out;
}

export function displayWidth(text) {
  let width = 0;
  let max = 0;
  for (const ch of String(text ?? '')) {
    if (ch === '\n') {
      if (width > max) max = width;
      width = 0;
    } else if (ch === '\t') {
      width += TAB_WIDTH - (width % TAB_WIDTH);
    } else {
      width += charWidth(ch);
    }
  }
  return Math.max(max, width);
}

function padEndWidth(text, width) {
  const pad = width - displayWidth(text);
  return pad > 0 ? text + ' '.repeat(pad) : text;
}

export function truncate(text, width) {
  const expanded = expandTabs(String(text ?? ''));
  if (width <= 0) return '';
  if (displayWidth(expanded) <= width) return expanded;
  if (width === 1) return '…';
  const limit = width - 1;
  let out = '';
  let col = 0;
  for (const ch of expanded) {
    const cw = charWidth(ch);
    if (col + cw > limit) break;
    out += ch;
    col += cw;
  }
  return out + '…';
}

// Hard display-width wrap: outputs and code keep their columns, and nothing is re-flowed mid-word.
export function wrapText(text, width) {
  const max = Math.max(1, Math.floor(width));
  const lines = [];
  for (const raw of expandTabs(String(text ?? '').replace(/\r\n?/g, '\n')).split('\n')) {
    if (raw.length === 0) {
      lines.push('');
      continue;
    }
    let line = '';
    let col = 0;
    for (const ch of raw) {
      const cw = charWidth(ch);
      if (cw > 0 && col > 0 && col + cw > max) {
        lines.push(line);
        line = ch;
        col = cw;
      } else {
        line += ch;
        col += cw;
      }
    }
    lines.push(line);
  }
  return lines;
}

// Word-aware display-width wrap for prose; falls back to hard wrap for tokens wider than `width`.
export function wrapProse(text, width) {
  const max = Math.max(1, Math.floor(width));
  const lines = [];
  for (const raw of expandTabs(String(text ?? '').replace(/\r\n?/g, '\n')).split('\n')) {
    if (raw.length === 0) {
      lines.push('');
      continue;
    }
    if (displayWidth(raw) <= max) {
      lines.push(raw);
      continue;
    }
    const tokens = raw.match(/\S+|\s+/g) ?? [raw];
    let line = '';
    let col = 0;
    for (const tok of tokens) {
      const isSpace = /^\s+$/.test(tok);
      const tw = displayWidth(tok);
      if (isSpace) {
        if (col === 0) {
          // Preserve leading indentation on a fresh line.
          if (tw <= max) {
            line += tok;
            col += tw;
          }
        } else if (col + tw <= max) {
          line += tok;
          col += tw;
        } else {
          lines.push(line.replace(/ +$/, ''));
          line = '';
          col = 0;
        }
        continue;
      }
      if (col > 0 && col + tw > max) {
        lines.push(line.replace(/ +$/, ''));
        line = '';
        col = 0;
      }
      if (tw <= max) {
        line += tok;
        col += tw;
      } else {
        for (const ch of tok) {
          const cw = charWidth(ch);
          if (cw > 0 && col > 0 && col + cw > max) {
            lines.push(line);
            line = ch;
            col = cw;
          } else {
            line += ch;
            col += cw;
          }
        }
      }
    }
    if (line.length > 0 || col > 0) lines.push(line.replace(/ +$/, ''));
  }
  return lines;
}

// ---------- completion, pricing, workspace files ----------

const COMPLETION_SKIP_DIRS = new Set([
  '.git', '.jj', 'node_modules', '.jjh', '.beads', '.next', '.turbo', 'coverage', 'dist', 'build', 'target',
]);

// Bounded, deterministic workspace file listing for the @file picker (skips heavy/ignored dirs).
export function listWorkspaceFiles(root, { limit = 2000 } = {}) {
  const out = [];
  if (!root) return out;
  const stack = [''];
  while (stack.length && out.length < limit) {
    const rel = stack.pop();
    let entries;
    try {
      entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const dirs = [];
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!COMPLETION_SKIP_DIRS.has(entry.name)) dirs.push(path);
      } else if (entry.isFile()) {
        out.push(path);
        if (out.length >= limit) break;
      }
    }
    for (let i = dirs.length - 1; i >= 0; i--) stack.push(dirs[i]);
  }
  return out;
}

// Subsequence fuzzy score: higher is better, null when `query` is not a subsequence of `target`.
export function fuzzyScore(query, target) {
  const q = String(query ?? '').toLowerCase();
  const t = String(target ?? '').toLowerCase();
  if (!q) return 0;
  let qi = 0;
  let score = 0;
  let streak = 0;
  let last = -2;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] !== q[qi]) continue;
    streak = i === last + 1 ? streak + 1 : 1;
    score += 1 + streak * 2;
    if (i === 0) score += 4;
    const prev = t[i - 1];
    if (prev === '/' || prev === '_' || prev === '-' || prev === '.') score += 3;
    last = i;
    qi += 1;
  }
  return qi === q.length ? score - t.length * 0.01 : null;
}

function rankCandidates(items, query, keyOf, limit) {
  const ranked = [];
  for (const item of items) {
    const key = keyOf(item);
    const base = key.split('/').at(-1) ?? key;
    const score = query ? Math.max(fuzzyScore(query, key) ?? -Infinity, fuzzyScore(query, base) ?? -Infinity) : 0;
    if (score === -Infinity) continue;
    ranked.push({ item, score });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, limit).map((r) => r.item);
}

// Returns the active completion for the composer, or null: `/` opens the command palette,
// `@token` opens the fuzzy file picker. Pure so it is testable without a terminal.
export function completionFor(text, cursor, { files = [], commands = SLASH_COMMANDS, limit = 6 } = {}) {
  const value = String(text ?? '');
  const pos = Math.min(Math.max(0, cursor ?? 0), value.length);
  const before = value.slice(0, pos);
  // Slash palette: whole input is a single `/command` token being typed at the end.
  const slash = /^\/(\S*)$/.exec(before);
  if (slash && pos === value.length) {
    const matches = rankCandidates(commands, slash[1], (c) => c.name.replace(/^\//, ''), limit);
    if (matches.length === 0) return null;
    return {
      type: 'command',
      query: slash[1],
      start: 0,
      end: pos,
      items: matches.map((c) => ({ label: c.name, detail: c.desc, insert: `${c.name} ` })),
    };
  }
  // File picker: current whitespace-delimited token starts with `@`.
  const at = /(?:^|\s)@(\S*)$/.exec(before);
  if (at) {
    const lead = at[0].startsWith('@') ? 0 : 1;
    const start = at.index + lead;
    const matches = rankCandidates(files, at[1], (f) => f, limit);
    if (matches.length === 0) return null;
    return {
      type: 'file',
      query: at[1],
      start,
      end: pos,
      items: matches.map((f) => ({ label: `@${f}`, detail: '', insert: `${f} ` })),
    };
  }
  return null;
}

export function formatTokens(n) {
  const value = Math.max(0, Number(n) || 0);
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

// ---------- key parsing ----------

const SEQUENCES = [
  ['\x1b[A', 'up'], ['\x1b[B', 'down'], ['\x1b[C', 'right'], ['\x1b[D', 'left'],
  ['\x1bOA', 'up'], ['\x1bOB', 'down'], ['\x1bOC', 'right'], ['\x1bOD', 'left'],
  ['\x1b[H', 'home'], ['\x1b[F', 'end'], ['\x1b[1~', 'home'], ['\x1b[4~', 'end'],
  ['\x1b[5~', 'pageup'], ['\x1b[6~', 'pagedown'], ['\x1b[3~', 'delete'],
  ['\x1b[13;2u', 'newline'], ['\x1b[27;2;13~', 'newline'],
  ['\x1b\r', 'newline'], ['\x1b\n', 'newline'],
];
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const CONTROL = {
  '\r': 'enter', '\n': 'enter', '\x7f': 'backspace', '\b': 'backspace',
  '\x03': 'ctrl-c', '\x04': 'ctrl-d', '\x01': 'home', '\x05': 'end',
  '\x0f': 'toggle-tools', '\x12': 'toggle-thinking', '\x14': 'toggle-todos',
  '\x15': 'kill-start', '\x0b': 'kill-end', '\x17': 'kill-word', '\t': 'tab',
};

function parseKeysInner(text, state = null) {
  const keys = [];
  let i = 0;
  while (i < text.length) {
    if (state?.inPaste) {
      const endIdx = text.indexOf(PASTE_END, i);
      if (endIdx === -1) {
        state.pasteBuf += text.slice(i);
        break;
      }
      state.pasteBuf += text.slice(i, endIdx);
      const pasted = state.pasteBuf.replace(/\r\n?/g, '\n');
      state.inPaste = false;
      state.pasteBuf = '';
      if (pasted) keys.push({ key: 'paste', text: pasted });
      i = endIdx + PASTE_END.length;
      continue;
    }
    const ch = text[i];
    if (ch === '\x1b') {
      const rest = text.slice(i);
      if (rest.startsWith(PASTE_START)) {
        i += PASTE_START.length;
        const endIdx = text.indexOf(PASTE_END, i);
        if (endIdx !== -1) {
          const pasted = text.slice(i, endIdx).replace(/\r\n?/g, '\n');
          if (pasted) keys.push({ key: 'paste', text: pasted });
          i = endIdx + PASTE_END.length;
        } else if (state) {
          state.inPaste = true;
          state.pasteBuf = text.slice(i);
          break;
        } else {
          const pasted = text.slice(i).replace(/\r\n?/g, '\n');
          if (pasted) keys.push({ key: 'paste', text: pasted });
          break;
        }
        continue;
      }
      const mouse = SGR_MOUSE_RE.exec(rest);
      if (mouse) {
        const btn = Number(mouse[1]);
        const kind = mouse[4];
        if (kind === 'M' && btn === 64) keys.push({ key: 'wheel-up' });
        else if (kind === 'M' && btn === 65) keys.push({ key: 'wheel-down' });
        else keys.push({ key: 'mouse' });
        i += mouse[0].length;
        continue;
      }
      const hit = SEQUENCES.find(([seq]) => rest.startsWith(seq));
      if (hit) {
        keys.push({ key: hit[1] });
        i += hit[0].length;
        continue;
      }
      const csi = /^\x1b\[[0-9;?<]*[A-Za-z~]/.exec(rest);
      if (csi) {
        keys.push({ key: 'unknown' });
        i += csi[0].length;
        continue;
      }
      keys.push({ key: 'escape' });
      i += 1;
      continue;
    }
    if (CONTROL[ch]) {
      keys.push({ key: CONTROL[ch] });
      i += 1;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 32) {
      keys.push({ key: 'unknown' });
      i += 1;
      continue;
    }
    // Group a run of printable characters into one text key.
    let run = ch;
    i += 1;
    while (i < text.length && text[i] !== '\x1b' && !CONTROL[text[i]] && text.charCodeAt(i) >= 32) {
      run += text[i];
      i += 1;
    }
    keys.push({ key: 'text', text: run });
  }
  return keys;
}

export function parseKeys(chunk) {
  return parseKeysInner(String(chunk ?? ''), null);
}

export function createKeyParser() {
  const state = { inPaste: false, pasteBuf: '' };
  return (chunk) => parseKeysInner(String(chunk ?? ''), state);
}

// ---------- view reducer ----------

export function createView() {
  return {
    blocks: [],
    draft: '',
    draftThinking: '',
    draftTools: [],
    running: false,
    toolsExpanded: false,
    thinkingExpanded: false,
    turn: 0,
    step: 0,
    stopReason: null,
    lastErrorCode: null,
    usage: { input: 0, output: 0, cacheRead: 0 },
    contextTokens: 0,
    subagents: [],
    subagentCostUsd: 0,
    todos: [],
    todosCollapsed: false,
  };
}

const TOOL_OUTPUT_MAX_CHARS = 8192;

function unwrapToolContent(content) {
  if (typeof content !== 'string') return '';
  return content.replace(/^<tool_result[^>]*>\s*/s, '').replace(/\s*<\/tool_result>\s*$/s, '');
}

function toolOutputPreview(data) {
  const inner = unwrapToolContent(data?.content);
  if (!inner) return '';
  const clean = sanitizeTerminalText(inner);
  if (clean.length <= TOOL_OUTPUT_MAX_CHARS) return clean;
  return `${clean.slice(0, TOOL_OUTPUT_MAX_CHARS)}\n…[truncated]`;
}

function errorPreview(data) {
  if (data.denied) return '';
  if (typeof data.content !== 'string') return '';
  const inner = unwrapToolContent(data.content);
  try {
    const parsed = JSON.parse(inner);
    const message = parsed?.error?.message ?? parsed?.message;
    if (typeof message === 'string' && message) {
      return truncate(sanitizeTerminalText(message, { singleLine: true }).replace(/\s+/g, ' ').trim(), 160);
    }
  } catch {
    /* not JSON: show the raw text */
  }
  return truncate(sanitizeTerminalText(inner, { singleLine: true }).replace(/\s+/g, ' ').trim(), 160);
}

export function ingestEvent(view, event) {
  const data = event?.data ?? {};
  switch (event?.type) {
    case 'user/input': {
      const labels = (data.attachments ?? []).map((a) => formatAttachmentLabel(a));
      const text = [String(data.text ?? ''), ...labels].filter(Boolean).join('\n');
      view.blocks.push({ role: 'user', text });
      break;
    }
    case 'turn/begin':
      view.turn = data.turn ?? view.turn;
      view.step = 0;
      view.draft = '';
      view.draftThinking = '';
      view.draftTools = [];
      view.stopReason = null;
      view.lastErrorCode = null;
      view.subagents = [];
      break;
    case 'step/begin':
      view.step = data.step ?? view.step;
      view.draft = '';
      view.draftThinking = '';
      view.draftTools = [];
      view.lastErrorCode = null;
      break;
    case 'llm/stream': {
      const assistant = data.assistant ?? {};
      const thinkingText =
        typeof assistant.thinking === 'string' && assistant.thinking
          ? assistant.thinking
          : Array.isArray(assistant.providerContent)
            ? assistant.providerContent
                .filter((b) => b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking)
                .map((b) => b.thinking)
                .join('\n')
            : '';
      if (thinkingText) view.blocks.push({ role: 'thinking', text: thinkingText });
      if (assistant.text) view.blocks.push({ role: 'assistant', text: String(assistant.text) });
      view.draft = '';
      view.draftThinking = '';
      view.draftTools = [];
      break;
    }
    case 'tool/call':
      view.blocks.push({
        role: 'tool',
        callId: data.toolCallId,
        name: data.name ?? 'tool',
        argsRaw: String(data.argsRaw ?? ''),
        state: 'running',
        summary: '',
        detail: '',
        output: '',
      });
      break;
    case 'tool/result': {
      const command = data.meta?.command;
      const failed =
        Boolean(data.isError) ||
        Boolean(data.denied) ||
        Boolean(data.aborted) ||
        Boolean(command && (command.exitCode !== 0 || command.timedOut || command.aborted));
      const state = data.denied ? 'denied' : failed ? 'failed' : 'ok';
      const summary = data.ui?.summary ?? (command ? `exit ${command.exitCode ?? '?'}` : '');
      const detail = failed ? errorPreview(data) : '';
      const output = toolOutputPreview(data);
      const block = [...view.blocks].reverse().find((b) => b.role === 'tool' && b.callId === data.toolCallId);
      if (block) {
        block.state = state;
        block.summary = summary;
        block.detail = detail;
        block.output = output;
      } else {
        view.blocks.push({
          role: 'tool',
          callId: data.toolCallId,
          name: data.name ?? 'tool',
          argsRaw: '',
          state,
          summary,
          detail,
          output,
        });
      }
      break;
    }
    case 'llm/retry':
      view.draft = '';
      view.draftThinking = '';
      view.draftTools = [];
      view.blocks.push({
        role: 'info',
        text: `retry #${data.attempt ?? '?'}${data.code ? ` (${data.code})` : ''} in ${data.delayMs ?? '?'}ms`,
      });
      break;
    case 'tool/repair':
      view.blocks.push({ role: 'info', text: `args repair for ${data.tool}: ${data.accepted ? 'accepted' : 'rejected'}` });
      break;
    case 'llm/error':
      view.lastErrorCode = data.code ?? null;
      view.blocks.push({ role: 'error', text: `llm error ${data.code ?? ''}: ${data.message ?? ''}`.trim() });
      break;
    case 'step/error':
      view.blocks.push({ role: 'error', text: `step error: ${data.message ?? ''}` });
      break;
    case 'permission/error':
      view.blocks.push({ role: 'error', text: `permission error (${data.tool ?? 'tool'}): ${data.message ?? ''}` });
      break;
    case 'cache/usage':
      view.usage.input += data.inputTokens ?? 0;
      view.usage.output += data.outputTokens ?? 0;
      view.usage.cacheRead += data.cacheReadTokens ?? 0;
      // Latest prompt+completion size approximates the live context occupancy.
      view.contextTokens = (data.inputTokens ?? 0) + (data.outputTokens ?? 0);
      break;
    case 'compaction':
      if (data.reason === 'fork' && Array.isArray(data.postMessages)) {
        const shortParent = String(data.parentSessionId ?? '').slice(0, 8);
        view.blocks.push({
          role: 'info',
          text: `continued from session ${shortParent || 'previous'} (${data.postMessages.length} messages)`,
        });
        for (const msg of data.postMessages) {
          if (
            msg.role === 'user' &&
            typeof msg.content === 'string' &&
            !msg.content.startsWith('<repo_instructions') &&
            !msg.content.startsWith('<memory') &&
            !msg.content.startsWith('<pinned_file') &&
            !msg.content.startsWith('<context_delta')
          ) {
            const labels = (msg.attachments ?? []).map((a) => formatAttachmentLabel(a));
            view.blocks.push({ role: 'user', text: [msg.content, ...labels].filter(Boolean).join('\n') });
          } else if (msg.role === 'assistant' && msg.content) {
            view.blocks.push({ role: 'assistant', text: String(msg.content) });
          }
        }
      }
      break;
    case 'subagent/start': {
      const id = String(data.workerId ?? data.name ?? view.subagents.length);
      const existing = view.subagents.find((w) => w.id === id);
      if (existing) {
        existing.state = 'running';
      } else {
        view.subagents.push({
          id,
          name: String(data.name ?? 'worker'),
          mode: String(data.mode ?? 'edit'),
          state: 'running',
          steps: 0,
        });
      }
      break;
    }
    case 'budget/exceeded':
      view.blocks.push({
        role: 'error',
        text: `budget exceeded: ${formatUsd(data.spentUsd)} / ${formatUsd(data.maxCostUsd)}`,
      });
      break;
    case 'subagent/end': {
      const id = String(data.workerId ?? data.name ?? '');
      const existing = view.subagents.find((w) => w.id === id);
      const nextState = data.ok ? 'ok' : 'failed';
      if (typeof data.costUsd === 'number' && Number.isFinite(data.costUsd) && data.costUsd > 0) {
        view.subagentCostUsd = (view.subagentCostUsd ?? 0) + data.costUsd;
      }
      if (existing) {
        existing.state = nextState;
        existing.steps = data.steps ?? existing.steps;
      } else {
        view.subagents.push({
          id: id || String(view.subagents.length),
          name: String(data.name ?? 'worker'),
          mode: String(data.mode ?? 'edit'),
          state: nextState,
          steps: data.steps ?? 0,
        });
      }
      break;
    }
    case 'subagent/merge': {
      const names = Array.isArray(data.merged) ? data.merged.join(', ') : '';
      if (data.hasConflicts) {
        const paths = Array.isArray(data.conflicts) ? data.conflicts.map((c) => c.path).join(', ') : '';
        view.blocks.push({
          role: 'error',
          text: `subagents merged (${names}) with conflicts${paths ? `: ${paths}` : ''}`,
        });
      } else if (names) {
        view.blocks.push({ role: 'info', text: `subagents merged: ${names}` });
      }
      break;
    }
    case 'todo/update':
      view.todos = Array.isArray(data.todos)
        ? data.todos.map((item) => ({
            id: String(item?.id ?? ''),
            content: String(item?.content ?? ''),
            status: String(item?.status ?? 'pending'),
          }))
        : [];
      break;
    case 'hook/run': {
      const label = `hook ${data.name ?? 'unnamed'} (${data.event ?? 'hook'})`;
      if (data.ok) {
        view.blocks.push({ role: 'info', text: `${label}: ok (${data.durationMs ?? 0}ms)` });
      } else {
        const detail = String(data.stderr || data.error || '').split(/\r?\n/)[0]?.trim();
        const verb = data.blocked ? 'blocked' : 'failed';
        const exitInfo = data.exitCode != null ? ` (exit ${data.exitCode})` : '';
        view.blocks.push({ role: 'error', text: `${label} ${verb}${exitInfo}${detail ? `: ${detail}` : ''}` });
      }
      break;
    }
    case 'turn/end':
      view.stopReason = data.reason ?? null;
      if (Array.isArray(view.subagents) && view.subagents.every((w) => w.state !== 'running')) {
        view.subagents = [];
      }
      if (data.error && data.error.code !== view.lastErrorCode) {
        view.blocks.push({ role: 'error', text: `${data.error.code}: ${data.error.message}` });
      } else if (!data.error && data.reason && data.reason !== 'completed') {
        view.blocks.push({ role: 'info', text: `stopped: ${data.reason}` });
      }
      break;
    default:
      break;
  }
  return view;
}

export function applyDelta(view, delta) {
  if (!delta) return;
  if (delta.type === 'thinking_delta') {
    view.draftThinking = `${view.draftThinking ?? ''}${delta.text ?? ''}`;
  } else if (delta.type === 'text_delta') {
    view.draft += delta.text ?? '';
  } else if (delta.type === 'tool_call_delta') {
    const index = delta.index ?? view.draftTools.length;
    const call = view.draftTools[index] ?? (view.draftTools[index] = { name: '', argsRaw: '' });
    if (delta.name) call.name = delta.name;
    if (typeof delta.argsRawDelta === 'string') call.argsRaw += delta.argsRawDelta;
    else if (typeof delta.argsRaw === 'string') call.argsRaw = delta.argsRaw;
  }
}

// ---------- rendering ----------

export function describeApproval(req) {
  const tier = sanitizeTerminalText(req.tier, { singleLine: true });
  const tool = sanitizeTerminalText(req.tool, { singleLine: true });
  if (req.tier === 'write') {
    const path = sanitizeTerminalText(req.path ?? req.tool, { singleLine: true });
    return `approve write ${path} (${tool})  [y] once  [a] always  [p] path  [n] deny`;
  }
  const target = (req.argv ?? [req.tool]).map((part) => sanitizeTerminalText(part, { singleLine: true })).join(' ');
  if (req.remoteMutating) {
    return `approve REMOTE PUSH ${target}  [y] once  [n] deny`;
  }
  return `approve ${tier} ${target}  [y] once  [n] deny`;
}

export function approvalChoice(key, req) {
  if (key.key === 'text') {
    const ch = key.text[0]?.toLowerCase();
    if (ch === 'y') return 'allow_once';
    if (ch === 'a' && !req?.remoteMutating) return req.tier === 'write' ? 'allow_tool' : 'allow_once';
    if (ch === 'p' && req.tier === 'write') return 'allow_path';
    if (ch === 'n') return 'deny';
  }
  if (key.key === 'enter' || key.key === 'escape') return 'deny';
  return undefined;
}

function toolIcon(state) {
  if (state === 'ok') return ['✓', GREEN];
  if (state === 'failed') return ['✗', RED];
  if (state === 'denied') return ['⊘', YELLOW];
  return ['⋯', DIM];
}

const BLOCK_CACHE = new WeakMap();

function renderMarkdownText(text, width) {
  const clean = sanitizeTerminalText(text);
  const lines = [];
  let inFence = false;
  for (const raw of clean.split('\n')) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      lines.push(paint(DIM, truncate(raw, width)));
      continue;
    }
    if (inFence) {
      for (const wrapped of wrapText(raw, width)) lines.push(paint(CYAN, wrapped));
    } else {
      for (const wrapped of wrapProse(raw, width)) lines.push(wrapped);
    }
  }
  return lines;
}

function renderThinkingLines(text, W, { expanded = false, live = false } = {}) {
  const clean = sanitizeTerminalText(text).trimEnd();
  if (!clean) return [];
  const rawLines = clean.split('\n');
  const lineLabel = `${rawLines.length} line${rawLines.length === 1 ? '' : 's'}`;
  const charLabel = `${clean.length} char${clean.length === 1 ? '' : 's'}`;
  const glyph = expanded ? '▾' : '▸';
  const verb = live ? 'thinking…' : 'thought';
  const out = [paint(DIM, truncate(`  ${glyph} ${verb} (${lineLabel} · ${charLabel})  [Ctrl+R]`, W))];
  if (expanded) {
    const innerWidth = Math.max(8, W - 6);
    for (const raw of rawLines) {
      for (const wrapped of wrapProse(raw, innerWidth)) {
        out.push(paint(DIM, `    │ ${wrapped}`));
      }
    }
  }
  return out;
}

function renderBlock(block, W, toolsExpanded, thinkingExpanded = false) {
  const cacheKey =
    block.role === 'tool'
      ? `${W}:${toolsExpanded ? 1 : 0}:${block.state}:${block.name}:${block.argsRaw}:${block.summary}:${block.detail}:${block.output ?? ''}`
      : block.role === 'thinking'
        ? `${W}:${thinkingExpanded ? 1 : 0}:thinking:${block.text ?? ''}`
        : `${W}:${block.role}:${block.text ?? ''}`;
  const cached = BLOCK_CACHE.get(block);
  if (cached && cached.key === cacheKey) return cached.lines;

  const lines = [];
  if (block.role === 'user') {
    wrapProse(sanitizeTerminalText(block.text), W - 2).forEach((line, i) => {
      const prefix = i === 0 ? paint(`${BOLD};${CYAN}`, '❯ ') : '  ';
      lines.push(prefix + paint(BOLD, line));
    });
  } else if (block.role === 'thinking') {
    lines.push(...renderThinkingLines(block.text, W, { expanded: thinkingExpanded, live: false }));
  } else if (block.role === 'assistant') {
    lines.push(...renderMarkdownText(block.text, W));
  } else if (block.role === 'tool') {
    const [icon, color] = toolIcon(block.state);
    const name = sanitizeTerminalText(block.name, { singleLine: true });
    const argsRaw = sanitizeTerminalText(block.argsRaw ?? '', { singleLine: true }).replace(/\s+/g, ' ').trim();
    const args = truncate(argsRaw, Math.max(8, W - 16 - displayWidth(name)));
    const head = `  ${icon} ${name}${args ? ` ${args}` : ''}`;
    lines.push(paint(color, truncate(head, W)));
    if (block.summary) lines.push(paint(DIM, truncate(`    ${sanitizeTerminalText(block.summary, { singleLine: true })}`, W)));
    if (block.detail) lines.push(paint(RED, truncate(`    ${sanitizeTerminalText(block.detail, { singleLine: true })}`, W)));
    if (toolsExpanded && block.output) {
      const outLines = wrapText(sanitizeTerminalText(block.output), Math.max(8, W - 4));
      const maxShown = 24;
      for (const ol of outLines.slice(0, maxShown)) {
        lines.push(paint(DIM, `    ${ol}`));
      }
      if (outLines.length > maxShown) {
        lines.push(paint(DIM, `    … (${outLines.length - maxShown} more lines)`));
      }
    }
  } else if (block.role === 'code') {
    const clean = sanitizeTerminalText(block.text);
    for (const raw of clean.split('\n')) {
      for (const wrapped of wrapText(raw, Math.max(8, W - 2))) {
        if (wrapped.startsWith('+') && !wrapped.startsWith('+++')) lines.push(paint(GREEN, `  ${wrapped}`));
        else if (wrapped.startsWith('-') && !wrapped.startsWith('---')) lines.push(paint(RED, `  ${wrapped}`));
        else lines.push(paint(DIM, `  ${wrapped}`));
      }
    }
  } else if (block.role === 'info') {
    lines.push(paint(DIM, truncate(`  · ${sanitizeTerminalText(block.text, { singleLine: true })}`, W)));
  } else if (block.role === 'error') {
    wrapProse(sanitizeTerminalText(block.text), W - 4).forEach((line, i) => {
      lines.push(paint(RED, (i === 0 ? '  ! ' : '    ') + line));
    });
  }

  BLOCK_CACHE.set(block, { key: cacheKey, lines });
  return lines;
}

export function renderBody(view, width) {
  const W = Math.max(10, width);
  const lines = [];
  const blank = () => {
    if (lines.length && lines.at(-1) !== '') lines.push('');
  };
  const toolsExpanded = Boolean(view.toolsExpanded);
  const thinkingExpanded = Boolean(view.thinkingExpanded);
  for (const block of view.blocks) {
    if (block.role === 'user' || block.role === 'assistant' || block.role === 'thinking') blank();
    lines.push(...renderBlock(block, W, toolsExpanded, thinkingExpanded));
  }
  if (view.running && view.draftThinking) {
    blank();
    lines.push(...renderThinkingLines(view.draftThinking, W, { expanded: thinkingExpanded, live: true }));
  }
  if (view.running && view.draft) {
    blank();
    lines.push(...renderMarkdownText(view.draft, W));
  }
  if (view.running) {
    for (const call of view.draftTools) {
      if (!call) continue;
      const callName = sanitizeTerminalText(call.name, { singleLine: true });
      const callArgs = sanitizeTerminalText(call.argsRaw ?? '', { singleLine: true });
      const preview = truncate(`${callName} ${callArgs}`.trim(), Math.max(8, W - 6));
      lines.push(paint(DIM, `  ⋯ ${preview}`));
    }
  }
  return lines;
}

function layoutComposer(input, width, maxRows) {
  const available = Math.max(1, width - 2);
  const maxBefore = Math.max(0, available - 1);
  const allChars = [...String(input.text ?? '')];
  const cursorIdx = Math.min(Math.max(0, input.cursor ?? 0), allChars.length);

  // Split into lines while tracking which line and column the cursor sits on.
  const lineChars = [[]];
  let cursorLine = 0;
  let cursorOffset = 0;
  for (let i = 0; i < allChars.length; i++) {
    if (i === cursorIdx) {
      cursorLine = lineChars.length - 1;
      cursorOffset = lineChars[cursorLine].length;
    }
    if (allChars[i] === '\n') {
      lineChars.push([]);
    } else {
      lineChars[lineChars.length - 1].push(allChars[i] === '\t' ? ' ' : allChars[i]);
    }
  }
  if (cursorIdx === allChars.length) {
    cursorLine = lineChars.length - 1;
    cursorOffset = lineChars[cursorLine].length;
  }

  const visibleCount = Math.min(Math.max(1, maxRows), lineChars.length);
  let firstLine = Math.max(0, cursorLine - visibleCount + 1);
  if (firstLine + visibleCount > lineChars.length) {
    firstLine = Math.max(0, lineChars.length - visibleCount);
  }

  const rows = [];
  let cursorCol = 3;
  for (let row = 0; row < visibleCount; row++) {
    const lineIdx = firstLine + row;
    const chars = lineChars[lineIdx];
    const widths = chars.map((ch) => charWidth(ch));
    let windowStart = 0;
    let beforeCursor = 0;
    if (lineIdx === cursorLine) {
      for (let i = 0; i < cursorOffset; i++) beforeCursor += widths[i];
      while (windowStart < cursorOffset && beforeCursor > maxBefore) {
        beforeCursor -= widths[windowStart];
        windowStart += 1;
      }
      cursorCol = Math.min(width, 3 + beforeCursor);
    }
    let windowEnd = windowStart;
    let used = 0;
    while (windowEnd < chars.length && used + widths[windowEnd] <= available) {
      used += widths[windowEnd];
      windowEnd += 1;
    }
    const visibleText = sanitizeTerminalText(chars.slice(windowStart, windowEnd).join(''), { singleLine: true });
    const prefix = lineIdx === 0 ? paint(`${BOLD};${MAGENTA}`, '❯ ') : paint(DIM, '· ');
    rows.push(prefix + visibleText);
  }

  return {
    rows,
    cursorLineOffset: cursorLine - firstLine,
    cursorCol,
  };
}

function renderApprovalLines(req, W, maxPreview) {
  const header = paint(
    `${BOLD};${YELLOW}`,
    ' ' + padEndWidth(truncate(describeApproval(req), W - 1), W - 1),
  );
  const out = [header];
  if (maxPreview <= 0) return out;
  for (const item of approvalPreview(req, { maxLines: maxPreview })) {
    let prefix = '  ';
    let color = DIM;
    if (item.kind === 'add') {
      prefix = '  + ';
      color = GREEN;
    } else if (item.kind === 'del') {
      prefix = '  - ';
      color = RED;
    } else if (item.kind === 'cmd') {
      prefix = '  $ ';
      color = CYAN;
    }
    const text = sanitizeTerminalText(item.text, { singleLine: true });
    out.push(paint(color, truncate(prefix + text, W)));
  }
  return out;
}

export function renderTodoLines(todos, W, { collapsed = false, maxRows = 7, running = false, spinner = 0 } = {}) {
  if (!Array.isArray(todos) || todos.length === 0 || maxRows <= 0) return [];
  const counts = summarizeTodos(todos);
  const spin = SPINNER[Math.abs(spinner) % SPINNER.length];
  const allDone = counts.completed + counts.cancelled === counts.total;
  const activeItem = todos.find((item) => item.status === 'in_progress');
  const nextPending = todos.find((item) => item.status === 'pending');

  if (collapsed || maxRows < 3) {
    if (activeItem) {
      const glyph = running ? spin : '▸';
      const label = sanitizeTerminalText(activeItem.content, { singleLine: true });
      return [paint(CYAN, truncate(`  ☑ plan ${counts.completed}/${counts.total} · ${glyph} ${label}`, W))];
    }
    if (allDone) {
      return [paint(GREEN, truncate(`  ☑ plan ${counts.completed}/${counts.total} done`, W))];
    }
    const nextText = nextPending ? ` · ☐ ${sanitizeTerminalText(nextPending.content, { singleLine: true })}` : '';
    return [paint(DIM, truncate(`  ☑ plan ${counts.completed}/${counts.total}${nextText}`, W))];
  }

  const maxVisible = Math.min(6, maxRows - 1);
  let start = 0;
  if (todos.length > maxVisible) {
    let focus = todos.findIndex((item) => item.status === 'in_progress');
    if (focus === -1) focus = todos.findIndex((item) => item.status === 'pending');
    if (focus === -1) focus = todos.length - 1;
    start = Math.max(0, focus - 1);
    if (start + maxVisible > todos.length) start = Math.max(0, todos.length - maxVisible);
  }
  const visible = todos.slice(start, start + maxVisible);
  const hidden = todos.length - visible.length;

  const headerParts = [`  ☑ plan  ${counts.completed}/${counts.total} done`];
  if (counts.inProgress > 0) headerParts.push(`${counts.inProgress} active`);
  if (hidden > 0) headerParts.push(`+${hidden} more`);
  const headerColor = counts.inProgress > 0 ? `${BOLD};${CYAN}` : allDone ? GREEN : DIM;
  const out = [paint(headerColor, truncate(`${headerParts.join('  ·  ')}  [Ctrl+T]`, W))];

  const textWidth = Math.max(1, W - 6);
  for (const item of visible) {
    const content = truncate(sanitizeTerminalText(item.content, { singleLine: true }), textWidth);
    if (item.status === 'in_progress') {
      const glyph = running ? spin : '▸';
      out.push(paint(`${BOLD};${CYAN}`, `    ${glyph} ${content}`));
    } else if (item.status === 'completed') {
      out.push(`    ${paint(GREEN, '✓')} ${paint(DIM, content)}`);
    } else if (item.status === 'cancelled') {
      out.push(paint(DIM, `    ⊘ ${content}`));
    } else {
      out.push(`    ☐ ${content}`);
    }
  }
  return out;
}

export function renderScreen({
  view,
  width = 100,
  height = 30,
  input = { text: '', cursor: 0 },
  approval = null,
  scroll = 0,
  spinner = 0,
  unicode = true,
  version = VERSION,
  providerLabel = '',
  sessionLabel = '',
  completion = null,
  queue = [],
  model = '',
  contextWindow = 128000,
  maxCostUsd = null,
  modelPricing = null,
  spentUsd = null,
}) {
  const W = Math.max(24, Math.floor(width));
  const H = Math.max(6, Math.floor(height));
  const lines = new Array(H).fill('');
  const cleanVersion = sanitizeTerminalText(version, { singleLine: true });
  const cleanProvider = sanitizeTerminalText(providerLabel, { singleLine: true });
  const cleanSession = sanitizeTerminalText(sessionLabel, { singleLine: true });
  const headerText = ` jjh ${cleanVersion}${cleanProvider ? `  ·  ${cleanProvider}` : ''}${cleanSession ? `  ·  ${cleanSession}` : ''}`;
  lines[0] = paint(`${INVERSE};${BOLD}`, padEndWidth(truncate(headerText, W), W));

  const completionItems = completion?.items ? completion.items.slice(0, 6) : [];
  let completionCount = Math.min(completionItems.length, Math.max(0, Math.min(6, H - 9)));
  const queueItems = Array.isArray(queue) ? queue : [];
  const queueCount = queueItems.length ? 1 : 0;
  const subagentItems = Array.isArray(view.subagents) ? view.subagents : [];
  const workersCount = subagentItems.length ? 1 : 0;
  const todoItems = Array.isArray(view.todos) ? view.todos : [];

  // Approval panel shows the actual change (diff lines / full command) before you answer.
  const maxPreview = approval ? Math.max(0, Math.min(6, H - 8)) : 0;
  const approvalLines = approval ? renderApprovalLines(approval, W, maxPreview) : [];
  const approvalHeight = approvalLines.length;
  const reserved = approvalHeight + completionCount + queueCount + workersCount;
  const maxComposerRows = Math.min(6, Math.max(1, Math.floor((H - 3 - reserved) / 3)));
  const composer = layoutComposer(input, W, maxComposerRows);
  const composerHeight = composer.rows.length;
  const inputTop = H - 1 - composerHeight;

  // Clamp popup rows so the header, one transcript row, and blocks still fit.
  const maxAbove = Math.max(0, inputTop - 4);
  completionCount = Math.min(completionCount, Math.max(0, maxAbove - approvalHeight - queueCount - workersCount));

  let cursor = inputTop;
  const queueRow = queueCount ? --cursor : -1;
  const workersRow = workersCount ? --cursor : -1;
  const completionTop = completionCount ? cursor - completionCount : cursor;
  if (completionCount) cursor = completionTop;
  const approvalTop = approvalHeight ? cursor - approvalHeight : cursor;
  if (approvalHeight) cursor = approvalTop;
  const remainingForTodos = Math.max(0, cursor - 3);
  const todoLines = todoItems.length
    ? renderTodoLines(todoItems, W, {
        collapsed: Boolean(view.todosCollapsed) || approvalHeight > 0 || completionCount > 0,
        maxRows: Math.min(7, remainingForTodos),
        running: Boolean(view.running),
        spinner,
      })
    : [];
  const todoHeight = todoLines.length;
  const todoTop = todoHeight ? cursor - todoHeight : cursor;
  if (todoHeight) cursor = todoTop;
  const bodyBottom = cursor - 1;
  const bodyHeight = Math.max(1, bodyBottom - 1);
  const body = renderBody(view, W);
  if (body.length === 0 && bodyHeight >= 16 && W >= 74 && unicode && !approvalHeight && !completionCount && !todoHeight) {
    const welcome = renderWelcomeLines({
      width: W,
      version: cleanVersion,
      providerLabel: cleanProvider,
      sessionLabel: cleanSession,
    });
    const topPad = Math.max(0, Math.floor((bodyHeight - welcome.length) / 2));
    for (let i = 0; i < welcome.length && 1 + topPad + i < H - 1; i++) {
      lines[1 + topPad + i] = welcome[i];
    }
  }
  if (!body.length && !lines.slice(1).some(Boolean) && !approvalHeight && !completionCount && !todoHeight) {
    lines[1] = paint(BOLD, truncate(' Describe a task below', W));
    if (bodyHeight >= 3) lines[2] = paint(DIM, truncate(' Enter sends · /help', W));
  }
  const maxScroll = Math.max(0, body.length - bodyHeight);
  const offset = Math.min(Math.max(0, scroll), maxScroll);
  const end = body.length - offset;
  const start = Math.max(0, end - bodyHeight);
  const visible = body.slice(start, end);
  for (let i = 0; i < visible.length && 1 + i < H - 1; i++) lines[1 + i] = visible[i];

  if (todoHeight) {
    for (let i = 0; i < todoHeight && todoTop + i >= 1 && todoTop + i < H - 1; i++) {
      lines[todoTop + i] = todoLines[i];
    }
  }

  if (approvalHeight) {
    for (let i = 0; i < approvalHeight && approvalTop + i >= 1 && approvalTop + i < H - 1; i++) {
      lines[approvalTop + i] = approvalLines[i];
    }
  }

  if (completionCount) {
    const selected = Math.min(Math.max(0, completion?.selected ?? 0), completionCount - 1);
    for (let i = 0; i < completionCount; i++) {
      const item = completionItems[i];
      const raw = `${item.label ?? ''}${item.detail ? `  ${item.detail}` : ''}`;
      const content = truncate(` ${sanitizeTerminalText(raw, { singleLine: true })}`, W);
      lines[completionTop + i] =
        i === selected
          ? paint(INVERSE, padEndWidth(content, W))
          : paint(DIM, padEndWidth(content, W));
    }
  }

  if (workersCount && workersRow >= 1 && workersRow < H - 1) {
    const spin = SPINNER[Math.abs(spinner) % SPINNER.length];
    const parts = subagentItems.map((w) => {
      const glyph = w.state === 'running' ? spin : w.state === 'ok' ? '✓' : '✗';
      const label = sanitizeTerminalText(w.name, { singleLine: true });
      return `${glyph} ${label}`;
    });
    const anyFailed = subagentItems.some((w) => w.state === 'failed');
    const anyRunning = subagentItems.some((w) => w.state === 'running');
    const color = anyRunning ? CYAN : anyFailed ? RED : GREEN;
    lines[workersRow] = paint(color, truncate(`  ⚡ workers: ${parts.join('  ·  ')}`, W));
  }

  if (queueCount) {
    const first = sanitizeTerminalText(queueItems[0], { singleLine: true }).replace(/\s+/g, ' ').trim();
    const more = queueItems.length > 1 ? `  (+${queueItems.length - 1} more)` : '';
    lines[queueRow] = paint(YELLOW, truncate(`  ↳ queued: ${first}${more}`, W));
  }

  for (let i = 0; i < composerHeight; i++) {
    lines[inputTop + i] = composer.rows[i];
  }
  const cursorRow = inputTop + composer.cursorLineOffset + 1;
  const cursorCol = composer.cursorCol;

  const usage = view.usage;
  const scrollBadge = offset > 0 ? `  ↑ ${offset} lines` : '';
  const left = view.running
    ? `${SPINNER[Math.abs(spinner) % SPINNER.length]} working… (Ctrl+C abort)${scrollBadge}`
    : ` ready${scrollBadge}`;
  const windowTokens = Math.max(1, Number(contextWindow) || 128000);
  const ctxPct = Math.min(999, Math.round((100 * (view.contextTokens ?? 0)) / windowTokens));
  const baseCost = estimateCostUsd(model, usage, modelPricing);
  const totalCost =
    typeof spentUsd === 'number' && Number.isFinite(spentUsd)
      ? spentUsd
      : baseCost != null
        ? baseCost + (view.subagentCostUsd ?? 0)
        : null;
  const costText =
    maxCostUsd != null && totalCost != null
      ? ` · $${totalCost.toFixed(4)}/${formatUsd(maxCostUsd)}`
      : totalCost != null && (usage.input > 0 || usage.output > 0 || totalCost > 0)
        ? ` · $${totalCost.toFixed(4)}`
        : '';
  const cacheText = usage.cacheRead ? ` cache ${formatTokens(usage.cacheRead)}` : '';
  const right = `turn ${view.turn} step ${view.step} · ctx ${ctxPct}% · ${formatTokens(usage.input)} in ${formatTokens(usage.output)} out${cacheText}${costText} · /help `;
  const gap = Math.max(1, W - displayWidth(left) - displayWidth(right));
  const statusText = padEndWidth(truncate(`${left}${' '.repeat(gap)}${right}`, W), W);
  lines[H - 1] = paint(`${INVERSE};${DIM}`, statusText);

  return { lines, cursorRow, cursorCol, scroll: offset, maxScroll, bodyLength: body.length };
}

// ---------- interactive driver ----------

export function classicClassify(result) {
  if (!result) return false;
  if (FAILED_STOP_REASONS.has(result.stopReason)) return false;
  return Boolean(result.ok);
}

export async function runTui({ options, opts = {}, io, runtime: injected = null }) {
  const stdin = io.stdin;
  const stdout = io.stdout;
  const env = io.env ?? {};
  const { caps, selected, discovered } = context({ opts, io, ui: readUiEnv(env),
    configPath: resolveConfigPath({ configPath: opts.config, env }) });
  const theme = getTheme(selected.name, discovered);
  const proc = io.process ?? process;
  const width = () => Math.max(24, Math.min(240, Number(stdout.columns) || 100));
  const height = () => Math.max(8, Number(stdout.rows) || 30);

  const view = createView();
  const input = { text: '', cursor: 0 };
  const history = [];
  let historyIndex = 0;
  let historyDraft = '';
  let timer = null;
  let scroll = 0;
  let lastBodyLength = 0;
  let spinner = 0;
  let nextApprovalId = 0;
  let pendingApproval = null; // { id, req, resolve }
  let controller = null;
  let activeRun = null;
  let lastOk = true;
  let renderTimer = null;
  let finished = false;
  let finalized = false;
  const queue = [];
  let pendingImages = [...(options.initialAttachments ?? [])];
  let completionIndex = 0;
  let completionDismissed = false;
  let filesCache = null;
  let filesCacheAt = 0;
  const parseChunk = createKeyParser();
  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const enterScreen = () => {
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
    stdin.resume?.();
    stdin.setEncoding?.('utf8');
    // Alternate screen, hide cursor, bracketed paste, SGR mouse wheel tracking.
    stdout.write(`${ESC}?1049h${ESC}?2004h${ESC}?1000h${ESC}?1006h${ESC}?25l${ESC}2J${ESC}H`);
  };
  let screenEntered = false;
  const leaveScreen = () => {
    if (!screenEntered) return;
    screenEntered = false;
    stdout.write(`${RESET}${ESC}?1006l${ESC}?1000l${ESC}?2004l${ESC}?25h${ESC}?1049l`);
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
    stdin.pause?.();
  };

  const sessionInfo = () => {
    const header = runtime?.session?.header ?? {};
    const workspace = String(header.workspaceRoot ?? '').replace(/[\\/]+$/, '');
    const folder = workspace.split(/[\\/]/).filter(Boolean).at(-1) ?? workspace;
    const id = String(header.sessionId ?? '').slice(0, 8);
    return [folder, id && `session ${id}`].filter(Boolean).join(' · ');
  };

  const getWorkspaceFiles = () => {
    const now = Date.now();
    if (filesCache && now - filesCacheAt < 5000) return filesCache;
    const root = runtime?.config?.workspaceRoot ?? options.workspaceRoot ?? options.workspace ?? process.cwd();
    filesCache = listWorkspaceFiles(root);
    filesCacheAt = now;
    return filesCache;
  };

  const getCustomCommands = () => {
    const cmds = runtime?.reloadCommands ? runtime.reloadCommands() : (runtime?.customCommands ?? []);
    if (runtime) runtime.customCommands = cmds;
    return cmds;
  };

  const currentCompletion = () => {
    if (completionDismissed || pendingApproval) return null;
    const before = input.text.slice(0, input.cursor);
    const files = before.includes('@') ? getWorkspaceFiles() : [];
    const custom = before.startsWith('/')
      ? (runtime?.customCommands ?? []).map((c) => ({
          name: c.name,
          desc: `${c.argumentHint ? `${c.argumentHint} · ` : ''}${c.description} [${c.source}]`,
        }))
      : [];
    return completionFor(input.text, input.cursor, {
      files,
      commands: custom.length ? [...SLASH_COMMANDS, ...custom] : SLASH_COMMANDS,
    });
  };

  const resetCompletion = () => {
    completionIndex = 0;
    completionDismissed = false;
  };

  const render = () => {
    if (finished || !screenEntered) return;
    const W = width();
    const H = height();
    const activeModel = runtime?.config?.model ?? options.model ?? '';
    const activeProvider = runtime?.config?.provider ?? options.provider;
    const providerLabel = activeModel && activeProvider
      ? `${activeProvider}:${activeModel}`
      : (activeProvider ?? '');
    const currentBodyLen = renderBody(view, W).length;
    if (scroll > 0 && currentBodyLen > lastBodyLength) {
      scroll += currentBodyLen - lastBodyLength;
    }
    const completion = currentCompletion();
    const costInfo = runtime?.costSummary ? runtime.costSummary() : null;
    const spentUsd =
      costInfo && (costInfo.pricedSteps > 0 || costInfo.subagentCostUsd > 0 || runtime?.config?.maxCostUsd != null)
        ? costInfo.spentUsd
        : null;
    const screen = renderScreen({
      unicode: caps.unicode,
      view,
      width: W,
      height: H,
      input,
      approval: pendingApproval?.req ?? null,
      scroll,
      spinner,
      providerLabel,
      sessionLabel: sessionInfo(),
      completion: completion ? { ...completion, selected: completionIndex } : null,
      queue,
      model: activeModel,
      contextWindow: runtime?.config?.contextWindow ?? 128000,
      maxCostUsd: runtime?.config?.maxCostUsd ?? null,
      modelPricing: runtime?.config?.modelPricing ?? null,
      spentUsd,
    });
    scroll = screen.scroll;
    lastBodyLength = screen.bodyLength;
    let frame = `${ESC}H`;
    themedFrame(theme, caps, screen.lines).forEach((line, i) => {
      frame += `${ESC}${i + 1};1H${ESC}2K${line}`;
    });
    frame += view.running ? `${ESC}?25l` : `${ESC}${screen.cursorRow};${screen.cursorCol}H${ESC}?25h`;
    stdout.write(frame);
  };

  const requestRender = () => {
    if (renderTimer || finished) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      if (!finished) render();
    }, 16);
    renderTimer.unref?.();
  };

  let runtime = injected;
  const resolvePendingApproval = (id, choice) => {
    if (!pendingApproval || pendingApproval.id !== id) return false;
    const pending = pendingApproval;
    pendingApproval = null;
    pending.resolve(choice);
    return true;
  };
  const askApproval = (req) =>
    new Promise((resolve) => {
      const id = ++nextApprovalId;
      pendingApproval = { id, req, resolve };
      render();
    });

  if (!runtime) {
    const mode = opts['permission-mode'] ?? options.permissionMode ?? 'default';
    options.approvalPrompt = async (req) => {
      if (mode === 'plan') return 'deny';
      if (req.tier === 'write' && (opts.yes || opts['auto-write'] || mode === 'bypass' || mode === 'acceptEdits')) {
        return 'allow_tool';
      }
      // Remote-mutating tools (jj_git_push) always prompt explicitly even in bypass/--yes/--auto-exec.
      if (!req.remoteMutating && (req.tier === 'process' || req.tier === 'network') && (opts.yes || opts['auto-exec'] || mode === 'bypass')) {
        return 'allow_once';
      }
      return askApproval(req);
    };
    options.onStreamDelta = (delta) => {
      applyDelta(view, delta);
      if (view.running) requestRender();
    };
    runtime = createRuntime(options);
  }

  for (const event of runtime.session.events) ingestEvent(view, event);
  runtime.session.subscribe((event) => {
    ingestEvent(view, event);
    requestRender();
  });

  const completeShutdown = async (code) => {
    if (finalized) return;
    finalized = true;
    const shouldSeal = !opts['no-seal'];
    if (shouldSeal) {
      try {
        runtime.session.seal();
      } catch {
        /* sealing a damaged log must not hang the exit */
      }
    }
    const validation = validateReplay(runtime.session.entries());
    leaveScreen();
    const safePath = sanitizeTerminalText(runtime.session.path, { singleLine: true });
    stdout.write(
      `\njjh session ${safePath}  ·  ${runtime.session.events.length} events  ·  validation ${validation.ok ? 'OK' : 'FAILED'}\n`,
    );
    if (!validation.ok) lastOk = false;
    try {
      await runtime.close?.();
    } catch {
      /* closing an MCP child must not hide the session outcome */
    }
    resolveExit(validation.ok ? code : 1);
  };

  const shutdown = (code) => {
    if (finished) return;
    finished = true;
    if (pendingApproval) {
      resolvePendingApproval(pendingApproval.id, 'deny');
    }
    controller?.abort();
    if (timer) clearInterval(timer);
    if (renderTimer) clearTimeout(renderTimer);
    stdin.removeListener?.('data', onData);
    stdin.removeListener?.('end', onEnd);
    stdout.removeListener?.('resize', requestRender);
    proc.removeListener?.('SIGTERM', onSigterm);
    proc.removeListener?.('SIGINT', onSigint);
    if (!activeRun) {
      completeShutdown(code);
      return;
    }
    const sealTimer = setTimeout(() => completeShutdown(code), 2000);
    sealTimer.unref?.();
    activeRun.finally(() => {
      clearTimeout(sealTimer);
      completeShutdown(code);
    });
  };

  const runJjSlash = async (label, jjArgs) => {
    if (!runtime?.process?.exec) {
      view.blocks.push({ role: 'error', text: `${label}: process seam unavailable` });
      render();
      return;
    }
    const jjBin = runtime.config?.jjBin ?? 'jj';
    try {
      const res = await runtime.process.exec([jjBin, ...jjArgs]);
      const out = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
      if (res.exitCode !== 0) {
        view.blocks.push({ role: 'error', text: `${label} failed (exit ${res.exitCode})${out ? `: ${out}` : ''}` });
      } else if (out) {
        view.blocks.push({ role: 'info', text: label });
        view.blocks.push({ role: 'code', text: out });
      } else {
        view.blocks.push({ role: 'info', text: `${label}: clean (no output)` });
      }
    } catch (err) {
      view.blocks.push({ role: 'error', text: `${label}: ${err?.message ?? err}` });
    }
    render();
  };

  const executeCommand = async (rawText) => {
    const parts = rawText.trim().split(/\s+/);
    const name = parts[0].toLowerCase();
    const rest = parts.slice(1);
    if (name === '/help') {
      for (const line of HELP_LINES) view.blocks.push({ role: 'info', text: line });
    } else if (name === '/attach') {
      const imagePath = rest.join(' ').trim();
      if (!imagePath) {
        view.blocks.push({ role: 'error', text: '/attach requires a file path' });
      } else {
        try {
          const [attachment] = loadImageAttachments([imagePath]);
          if (pendingImages.length >= 4) throw new AttachmentError('IMAGE_LIMIT', 'at most 4 images per turn');
          pendingImages.push(attachment);
          view.blocks.push({ role: 'info', text: `attached ${formatAttachmentLabel(attachment)}` });
        } catch (err) {
          view.blocks.push({ role: 'error', text: `/attach failed: ${err?.message ?? err}` });
        }
      }
    } else if (name === '/remember') {
      let fact = rawText.trim().slice(parts[0].length).trim();
      let global = false;
      if (fact === '-g' || fact === '--global') {
        global = true;
        fact = '';
      } else if (fact.startsWith('-g ')) {
        global = true;
        fact = fact.slice(3).trim();
      } else if (fact.startsWith('--global ')) {
        global = true;
        fact = fact.slice(9).trim();
      }
      if (!fact) {
        view.blocks.push({ role: 'error', text: '/remember requires a fact (usage: /remember [-g|--global] <fact>)' });
      } else {
        try {
          const target = resolveWritableMemoryTarget(runtime.config, { global });
          const res = appendMemoryFact(target.path, fact, {
            isProject: target.isProject,
            workspaceRoot: runtime.config.workspaceRoot,
            redactor: runtime.config.redactor,
          });
          view.blocks.push({ role: 'info', text: `remembered (${target.scope}: ${target.displayPath}): ${res.line}` });
        } catch (err) {
          view.blocks.push({ role: 'error', text: `/remember failed: ${err?.message ?? err}` });
        }
      }
    } else if (name === '/memory') {
      if (runtime.config.memory === null) {
        view.blocks.push({ role: 'info', text: 'memory: disabled (--memory none or JJH_MEMORY=off)' });
      } else {
        const sources = listMemorySources(runtime.config);
        const lines = [];
        for (const s of sources) {
          const cap = s.truncated ? ' [TRUNCATED]' : '';
          lines.push(`[${s.scope}] ${s.displayPath} (${s.bytes}/${s.maxBytes} B${cap})`);
          if (!s.exists || s.entries.length === 0) lines.push('  (empty)');
          else for (const e of s.entries) lines.push(`  ${e.index}. ${e.date ? `[${e.date}] ` : ''}${e.text}`);
        }
        view.blocks.push({ role: 'info', text: 'memory' });
        view.blocks.push({ role: 'code', text: lines.join('\n') });
      }
    } else if (name === '/session') {
      view.blocks.push({ role: 'info', text: runtime.session.path });
    } else if (name === '/clear') {
      view.blocks = [];
      scroll = 0;
    } else if (name === '/todos') {
      const sub = (rest[0] ?? '').toLowerCase();
      if (sub === 'clear') {
        runtime.session.append('todo/update', {
          toolCallId: null,
          todos: [],
          counts: summarizeTodos([]),
          source: 'user',
        });
        view.blocks.push({ role: 'info', text: 'todos cleared' });
      } else if (sub === 'toggle') {
        view.todosCollapsed = !view.todosCollapsed;
        view.blocks.push({ role: 'info', text: `checklist ${view.todosCollapsed ? 'collapsed' : 'expanded'}` });
      } else if (view.todos.length === 0) {
        view.blocks.push({ role: 'info', text: 'todos: empty' });
      } else {
        view.todosCollapsed = false;
        const counts = summarizeTodos(view.todos);
        view.blocks.push({ role: 'info', text: formatTodoSummary(counts) });
        view.blocks.push({ role: 'code', text: formatTodoLines(view.todos).join('\n') });
      }
    } else if (name === '/expand' || name === '/tools') {
      view.toolsExpanded = !view.toolsExpanded;
      view.blocks.push({ role: 'info', text: `tool output ${view.toolsExpanded ? 'expanded' : 'collapsed'}` });
    } else if (name === '/thinking') {
      const arg = (rest[0] ?? '').toLowerCase();
      if (arg === 'on' || arg === 'show') view.thinkingExpanded = true;
      else if (arg === 'off' || arg === 'hide') view.thinkingExpanded = false;
      else view.thinkingExpanded = !view.thinkingExpanded;
      view.blocks.push({ role: 'info', text: `thinking ${view.thinkingExpanded ? 'expanded' : 'collapsed'}` });
    } else if (name === '/model') {
      const nextModel = rest.join(' ').trim();
      const provider = runtime?.config?.provider ?? options.provider ?? 'mock';
      if (!nextModel) {
        const cur = runtime?.config?.model ?? options.model ?? '(default)';
        view.blocks.push({ role: 'info', text: `model: ${provider}:${cur}` });
      } else if (
        runtime?.config?.maxCostUsd != null &&
        !resolveModelPricing(nextModel, runtime?.config?.modelPricing)
      ) {
        view.blocks.push({
          role: 'error',
          text: `cannot switch to "${nextModel}" while --max-cost (${formatUsd(runtime.config.maxCostUsd)}) is active: model has no known pricing`,
        });
      } else {
        if (runtime?.config) runtime.config.model = nextModel;
        if (runtime?.inner && 'model' in runtime.inner) runtime.inner.model = nextModel;
        options.model = nextModel;
        view.blocks.push({ role: 'info', text: `switched model to ${provider}:${nextModel}` });
      }
    } else if (name === '/mcp') {
      if (!runtime?.mcp) {
        view.blocks.push({ role: 'info', text: 'mcp: no servers configured (set mcpServers in ~/.jjh/config.json or .jjh/mcp.json)' });
      } else {
        try {
          const results = await runtime.mcp.inspect();
          if (results.length === 0) {
            view.blocks.push({ role: 'info', text: 'mcp: no enabled servers' });
          }
          for (const server of results) {
            if (server.ok) {
              const list = server.tools.length ? server.tools.join(', ') : '(no tools)';
              view.blocks.push({
                role: 'info',
                text: `mcp ${server.name}: ${server.tools.length} tool${server.tools.length === 1 ? '' : 's'} · ${list}`,
              });
            } else {
              view.blocks.push({ role: 'error', text: `mcp ${server.name}: ${server.error}` });
            }
          }
        } catch (err) {
          view.blocks.push({ role: 'error', text: `/mcp failed: ${err?.message ?? err}` });
        }
      }
    } else if (name === '/status') {
      await runJjSlash('jj status', ['status']);
      return true;
    } else if (name === '/diff') {
      await runJjSlash(`jj diff${rest.length ? ` ${rest.join(' ')}` : ''}`, ['diff', ...rest]);
      return true;
    } else if (name === '/undo') {
      await runJjSlash('jj undo', ['undo']);
      return true;
    } else if (name === '/land') {
      const rawLandArgs = rawText.trim().slice(parts[0].length).trim();
      await runLand({
        runtime,
        rawArgs: rawLandArgs,
        confirm: (req) => askApproval(req),
        emit: (kind, text) => {
          view.blocks.push({ role: kind, text });
          render();
        },
      });
      render();
      return true;
    } else if (name === '/commands') {
      const cmds = getCustomCommands();
      if (cmds.length === 0) {
        view.blocks.push({ role: 'info', text: 'no custom commands found (add .jjh/commands/*.md or ~/.jjh/commands/*.md)' });
      } else {
        view.blocks.push({ role: 'info', text: `${cmds.length} custom command${cmds.length === 1 ? '' : 's'}:` });
        const lines = cmds.map((c) => {
          const hint = c.argumentHint ? ` ${c.argumentHint}` : '';
          return `${c.name}${hint}  [${c.source}]  ${c.description}`;
        });
        view.blocks.push({ role: 'code', text: lines.join('\n') });
      }
    } else if (name === '/compact') {
      if (!runtime?.compaction?.compact) {
        view.blocks.push({ role: 'error', text: '/compact: compaction unavailable' });
      } else {
        try {
          const messages = deriveMessages(runtime.session.entries());
          const res = await runtime.compaction.compact({
            messages,
            trigger: 'manual',
            turn: view.turn,
            step: 0,
            atTurnBoundary: true,
          });
          if (res.compacted) {
            view.blocks.push({
              role: 'info',
              text: `compacted (${res.tokensBefore} -> ${res.tokensAfter} tokens)`,
            });
          } else {
            view.blocks.push({ role: 'info', text: `nothing to compact (${res.reason ?? 'below threshold'})` });
          }
        } catch (err) {
          view.blocks.push({ role: 'error', text: `/compact failed: ${err?.message ?? err}` });
        }
      }
    } else {
      view.blocks.push({ role: 'info', text: `unknown command ${name} — ${HELP_LINES[0]}` });
    }
    render();
    return true;
  };

  const submit = (raw) => {
    const text = raw.trim();
    if (finished) return;
    if (view.running) {
      if (!text && pendingImages.length === 0) {
        render();
        return;
      }
      // Mid-turn steering: queue the next prompt and run it as soon as this turn settles.
      if (queue.length >= 16) queue.shift();
      queue.push(text);
      history.push(text);
      historyIndex = history.length;
      historyDraft = '';
      input.text = '';
      input.cursor = 0;
      resetCompletion();
      render();
      return;
    }
    const loneImage = text ? tryLoadLoneImagePath(text) : null;
    if (loneImage) {
      if (pendingImages.length >= 4) {
        view.blocks.push({ role: 'error', text: 'at most 4 images per turn' });
      } else {
        pendingImages.push(loneImage);
        view.blocks.push({ role: 'info', text: `attached ${formatAttachmentLabel(loneImage)}` });
      }
      input.text = '';
      input.cursor = 0;
      render();
      return;
    }
    if (!text && pendingImages.length === 0) {
      render();
      return;
    }
    if (text.startsWith('/')) resetCompletion();
    const name = text.split(/\s+/)[0].toLowerCase();
    if (name === '/exit' || name === '/quit' || name === '/q') {
      shutdown(lastOk ? 0 : 1);
      return;
    }
    let promptText = text;
    if (text.startsWith('/')) {
      const matched = resolveCustomCommand(text, getCustomCommands());
      if (matched) {
        view.blocks.push({
          role: 'info',
          text: `${matched.command.name} (${matched.command.source}: ${matched.command.relPath})`,
        });
        promptText = matched.prompt;
      } else {
        input.text = '';
        input.cursor = 0;
        scroll = 0;
        history.push(text);
        historyIndex = history.length;
        const cmdPromise = executeCommand(text).finally(() => {
          if (activeRun === cmdPromise) activeRun = null;
        });
        activeRun = cmdPromise;
        return;
      }
    }
    history.push(text);
    historyIndex = history.length;
    historyDraft = '';
    input.text = '';
    input.cursor = 0;
    scroll = 0;
    view.running = true;
    view.stopReason = null;
    controller = new AbortController();
    render();
    const runPromise = (async () => {
      try {
        const attachments = pendingImages;
        pendingImages = [];
        const result = await runtime.run({ text: promptText, attachments, signal: controller.signal, seal: false });
        lastOk = classicClassify(result);
      } catch (err) {
        if (!finished) {
          lastOk = false;
          view.blocks.push({ role: 'error', text: `error: ${err?.message ?? err}${err?.code ? ` (${err.code})` : ''}` });
        }
      } finally {
        view.running = false;
        controller = null;
        view.draft = '';
        view.draftThinking = '';
        view.draftTools = [];
        if (activeRun === runPromise) activeRun = null;
        render();
        if (!finished && !finalized && queue.length > 0) {
          submit(queue.shift());
        }
      }
    })();
    activeRun = runPromise;
  };

  const chars = () => [...input.text];
  const insertText = (text) => {
    const list = chars();
    const pieces = [...text];
    list.splice(input.cursor, 0, ...pieces);
    input.text = list.join('');
    input.cursor += pieces.length;
    resetCompletion();
  };

  const applyCompletion = (completion, item) => {
    const before = input.text.slice(0, Math.max(0, completion.start));
    const after = input.text.slice(Math.min(input.text.length, completion.end));
    input.text = `${before}${item.insert}${after}`;
    input.cursor = [...`${before}${item.insert}`].length;
    resetCompletion();
  };

  const browseHistory = (direction) => {
    if (!history.length) return;
    if (direction === 'up') {
      if (historyIndex === history.length) historyDraft = input.text;
      if (historyIndex > 0) historyIndex -= 1;
    } else if (historyIndex < history.length) {
      historyIndex += 1;
    }
    input.text = historyIndex === history.length ? historyDraft : history[historyIndex];
    input.cursor = chars().length;
    resetCompletion();
  };

  const moveVerticalInComposer = (direction) => {
    const list = chars();
    if (!list.includes('\n')) return false;
    const lineStarts = [0];
    for (let i = 0; i < list.length; i++) {
      if (list[i] === '\n') lineStarts.push(i + 1);
    }
    let lineIdx = 0;
    for (let i = 0; i < lineStarts.length; i++) {
      if (lineStarts[i] <= input.cursor) lineIdx = i;
    }
    const col = input.cursor - lineStarts[lineIdx];
    const targetLine = direction === 'up' ? lineIdx - 1 : lineIdx + 1;
    if (targetLine < 0 || targetLine >= lineStarts.length) return false;
    const targetEnd = targetLine + 1 < lineStarts.length ? lineStarts[targetLine + 1] - 1 : list.length;
    input.cursor = Math.min(targetEnd, lineStarts[targetLine] + col);
    return true;
  };

  const onKey = (key) => {
    if (pendingApproval) {
      const approvalId = pendingApproval.id;
      if (key.key === 'ctrl-c') {
        queue.length = 0;
        resolvePendingApproval(approvalId, 'deny');
        controller?.abort();
        render();
        return;
      }
      if (key.key === 'paste' || key.key === 'mouse' || key.key === 'wheel-up' || key.key === 'wheel-down') {
        return;
      }
      const choice = approvalChoice(key, pendingApproval.req);
      if (choice !== undefined) {
        resolvePendingApproval(approvalId, choice);
        render();
      }
      return;
    }
    if (key.key === 'ctrl-c') {
      if (view.running && controller) {
        queue.length = 0;
        controller.abort();
        render();
      } else {
        shutdown(lastOk ? 0 : 1);
      }
      return;
    }
    if (key.key === 'ctrl-d') {
      if (!input.text && !view.running) shutdown(lastOk ? 0 : 1);
      return;
    }
    if (key.key === 'escape') {
      if (!completionDismissed) {
        completionDismissed = true;
        render();
      }
      return;
    }
    if (key.key === 'tab') {
      const completion = currentCompletion();
      if (completion && completion.items.length) {
        const index = Math.min(Math.max(0, completionIndex), completion.items.length - 1);
        applyCompletion(completion, completion.items[index]);
        render();
      }
      return;
    }
    if (key.key === 'toggle-tools') {
      view.toolsExpanded = !view.toolsExpanded;
      render();
      return;
    }
    if (key.key === 'toggle-thinking') {
      view.thinkingExpanded = !view.thinkingExpanded;
      render();
      return;
    }
    if (key.key === 'toggle-todos') {
      if (view.todos.length > 0) {
        view.todosCollapsed = !view.todosCollapsed;
        render();
      }
      return;
    }
    if (key.key === 'wheel-up') {
      scroll += 3;
      render();
      return;
    }
    if (key.key === 'wheel-down') {
      scroll = Math.max(0, scroll - 3);
      render();
      return;
    }
    if (key.key === 'mouse') {
      return;
    }
    if (key.key === 'newline') {
      insertText('\n');
      render();
      return;
    }
    if (key.key === 'paste') {
      const pastedImage = tryLoadLoneImagePath(key.text);
      if (pastedImage) {
        if (pendingImages.length >= 4) {
          view.blocks.push({ role: 'error', text: 'at most 4 images per turn' });
        } else {
          pendingImages.push(pastedImage);
          view.blocks.push({ role: 'info', text: `attached ${formatAttachmentLabel(pastedImage)}` });
        }
        render();
        return;
      }
      insertText(key.text);
      render();
      return;
    }
    if (key.key === 'enter') {
      // Backslash + Enter inserts a literal newline as a universal fallback.
      const list = chars();
      if (input.cursor > 0 && list[input.cursor - 1] === '\\') {
        list.splice(input.cursor - 1, 1, '\n');
        input.text = list.join('');
        resetCompletion();
        render();
        return;
      }
      submit(input.text);
      return;
    }
    if (key.key === 'text') {
      insertText(key.text);
    } else if (key.key === 'backspace') {
      if (input.cursor > 0) {
        const list = chars();
        list.splice(input.cursor - 1, 1);
        input.text = list.join('');
        input.cursor -= 1;
      }
      resetCompletion();
    } else if (key.key === 'delete') {
      const list = chars();
      if (input.cursor < list.length) {
        list.splice(input.cursor, 1);
        input.text = list.join('');
      }
      resetCompletion();
    } else if (key.key === 'left') {
      input.cursor = Math.max(0, input.cursor - 1);
      resetCompletion();
    } else if (key.key === 'right') {
      input.cursor = Math.min(chars().length, input.cursor + 1);
      resetCompletion();
    } else if (key.key === 'home' || key.key === 'kill-start') {
      if (key.key === 'kill-start') {
        const list = chars();
        list.splice(0, input.cursor);
        input.text = list.join('');
      }
      input.cursor = 0;
      resetCompletion();
    } else if (key.key === 'end' || key.key === 'kill-end') {
      const list = chars();
      if (key.key === 'kill-end') input.text = list.slice(0, input.cursor).join('');
      input.cursor = chars().length;
      resetCompletion();
    } else if (key.key === 'kill-word') {
      const list = chars();
      let i = input.cursor;
      while (i > 0 && /\s/.test(list[i - 1])) i -= 1;
      while (i > 0 && !/\s/.test(list[i - 1])) i -= 1;
      list.splice(i, input.cursor - i);
      input.text = list.join('');
      input.cursor = i;
      resetCompletion();
    } else if (key.key === 'up' || key.key === 'down') {
      const completion = currentCompletion();
      if (completion && completion.items.length) {
        const count = completion.items.length;
        const delta = key.key === 'up' ? -1 : 1;
        completionIndex = (Math.min(Math.max(0, completionIndex), count - 1) + delta + count) % count;
      } else if (!moveVerticalInComposer(key.key) && !view.running) {
        browseHistory(key.key);
      }
    } else if (key.key === 'pageup') {
      scroll += Math.max(1, Math.floor(height() / 2));
    } else if (key.key === 'pagedown') {
      scroll = Math.max(0, scroll - Math.max(1, Math.floor(height() / 2)));
    }
    render();
  };

  const onData = (chunk) => {
    for (const key of parseChunk(chunk)) {
      if (finished) break;
      onKey(key);
    }
  };
  const onEnd = () => shutdown(lastOk ? 0 : 1);
  const onSigterm = () => {
    controller?.abort();
    shutdown(143);
  };
  const onSigint = () => {
    controller?.abort();
    shutdown(130);
  };

  enterScreen();
  screenEntered = true;
  stdin.on('data', onData);
  stdin.on('end', onEnd);
  stdout.on?.('resize', requestRender);
  proc.on?.('SIGTERM', onSigterm);
  proc.on?.('SIGINT', onSigint);
  timer = setInterval(() => {
    if (caps.motion && view.running && !finished) {
      spinner += 1;
      render();
    }
  }, 90);
  timer.unref?.();
  render();
  if (options.initialPrompt) submit(options.initialPrompt);

  try {
    return await exited;
  } finally {
    if (!finished) {
      finished = true;
      if (timer) clearInterval(timer);
      if (renderTimer) clearTimeout(renderTimer);
      stdin.removeListener?.('data', onData);
      stdin.removeListener?.('end', onEnd);
      stdout.removeListener?.('resize', requestRender);
      proc.removeListener?.('SIGTERM', onSigterm);
      proc.removeListener?.('SIGINT', onSigint);
      leaveScreen();
    }
  }
}
