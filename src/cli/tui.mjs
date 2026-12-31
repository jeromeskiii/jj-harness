// Full-screen terminal UI for jjh chat. Zero dependencies: raw ANSI on the alternate screen.
// The view is a pure reducer over session events (`ingestEvent`), so rendering and keys can be tested
// without a terminal. Live tokens arrive through the runtime `onStreamDelta` observer, never the log.
import { readFileSync } from 'node:fs';
import { createRuntime } from '../runtime/wire.mjs';
import { validateReplay } from '../session/derive.mjs';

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

const FAILED_STOP_REASONS = new Set([
  'verify_failed_budget',
  'verify_failed_rolled_back',
  'max_steps',
  'max_steps_rolled_back',
  'length',
  'llm_error',
  'before_step_error',
]);

const HELP_LINES = [
  'commands: /help  /session  /clear  /exit  /quit',
  'keys: Enter send  ·  PgUp/PgDn scroll  ·  Up/Down history  ·  Ctrl+C abort/exit  ·  Ctrl+D exit',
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

// ---------- key parsing ----------

const SEQUENCES = [
  ['\x1b[A', 'up'], ['\x1b[B', 'down'], ['\x1b[C', 'right'], ['\x1b[D', 'left'],
  ['\x1bOA', 'up'], ['\x1bOB', 'down'], ['\x1bOC', 'right'], ['\x1bOD', 'left'],
  ['\x1b[H', 'home'], ['\x1b[F', 'end'], ['\x1b[1~', 'home'], ['\x1b[4~', 'end'],
  ['\x1b[5~', 'pageup'], ['\x1b[6~', 'pagedown'], ['\x1b[3~', 'delete'],
];
const CONTROL = {
  '\r': 'enter', '\n': 'enter', '\x7f': 'backspace', '\b': 'backspace',
  '\x03': 'ctrl-c', '\x04': 'ctrl-d', '\x01': 'home', '\x05': 'end',
  '\x15': 'kill-start', '\x0b': 'kill-end', '\x17': 'kill-word',
};

export function parseKeys(chunk) {
  const keys = [];
  const text = String(chunk ?? '');
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\x1b') {
      const rest = text.slice(i);
      const hit = SEQUENCES.find(([seq]) => rest.startsWith(seq));
      if (hit) {
        keys.push({ key: hit[1] });
        i += hit[0].length;
        continue;
      }
      const csi = /^\x1b\[[0-9;]*[A-Za-z~]/.exec(rest);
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

// ---------- view reducer ----------

export function createView() {
  return {
    blocks: [],
    draft: '',
    draftTools: [],
    running: false,
    turn: 0,
    step: 0,
    stopReason: null,
    lastErrorCode: null,
    usage: { input: 0, output: 0, cacheRead: 0 },
  };
}

function errorPreview(data) {
  if (data.denied) return '';
  if (typeof data.content !== 'string') return '';
  const inner = data.content.replace(/^<tool_result[^>]*>\s*/s, '').replace(/\s*<\/tool_result>\s*$/s, '');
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
    case 'user/input':
      view.blocks.push({ role: 'user', text: String(data.text ?? '') });
      break;
    case 'turn/begin':
      view.turn = data.turn ?? view.turn;
      view.step = 0;
      view.draft = '';
      view.draftTools = [];
      view.stopReason = null;
      view.lastErrorCode = null;
      break;
    case 'step/begin':
      view.step = data.step ?? view.step;
      view.draft = '';
      view.draftTools = [];
      view.lastErrorCode = null;
      break;
    case 'llm/stream': {
      const assistant = data.assistant ?? {};
      if (assistant.text) view.blocks.push({ role: 'assistant', text: String(assistant.text) });
      view.draft = '';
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
      const block = [...view.blocks].reverse().find((b) => b.role === 'tool' && b.callId === data.toolCallId);
      if (block) {
        block.state = state;
        block.summary = summary;
        block.detail = detail;
      } else {
        view.blocks.push({
          role: 'tool',
          callId: data.toolCallId,
          name: data.name ?? 'tool',
          argsRaw: '',
          state,
          summary,
          detail,
        });
      }
      break;
    }
    case 'llm/retry':
      view.draft = '';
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
            !msg.content.startsWith('<pinned_file') &&
            !msg.content.startsWith('<context_delta')
          ) {
            view.blocks.push({ role: 'user', text: msg.content });
          } else if (msg.role === 'assistant' && msg.content) {
            view.blocks.push({ role: 'assistant', text: String(msg.content) });
          }
        }
      }
      break;
    case 'turn/end':
      view.stopReason = data.reason ?? null;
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
  if (delta.type === 'text_delta') {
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
  return `approve ${tier} ${target}  [y] once  [n] deny`;
}

export function approvalChoice(key, req) {
  if (key.key === 'text') {
    const ch = key.text[0]?.toLowerCase();
    if (ch === 'y') return 'allow_once';
    if (ch === 'a') return req.tier === 'write' ? 'allow_tool' : 'allow_once';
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

export function renderBody(view, width) {
  const W = Math.max(10, width);
  const lines = [];
  const blank = () => {
    if (lines.length && lines.at(-1) !== '') lines.push('');
  };
  for (const block of view.blocks) {
    if (block.role === 'user') {
      blank();
      wrapText(sanitizeTerminalText(block.text), W - 2).forEach((line, i) => {
        const prefix = i === 0 ? paint(`${BOLD};${CYAN}`, '❯ ') : '  ';
        lines.push(prefix + paint(BOLD, line));
      });
    } else if (block.role === 'assistant') {
      blank();
      for (const line of wrapText(sanitizeTerminalText(block.text), W)) lines.push(line);
    } else if (block.role === 'tool') {
      const [icon, color] = toolIcon(block.state);
      const name = sanitizeTerminalText(block.name, { singleLine: true });
      const argsRaw = sanitizeTerminalText(block.argsRaw ?? '', { singleLine: true }).replace(/\s+/g, ' ').trim();
      const args = truncate(argsRaw, Math.max(8, W - 16 - displayWidth(name)));
      const head = `  ${icon} ${name}${args ? ` ${args}` : ''}`;
      lines.push(paint(color, truncate(head, W)));
      if (block.summary) lines.push(paint(DIM, truncate(`    ${sanitizeTerminalText(block.summary, { singleLine: true })}`, W)));
      if (block.detail) lines.push(paint(RED, truncate(`    ${sanitizeTerminalText(block.detail, { singleLine: true })}`, W)));
    } else if (block.role === 'info') {
      lines.push(paint(DIM, truncate(`  · ${sanitizeTerminalText(block.text, { singleLine: true })}`, W)));
    } else if (block.role === 'error') {
      wrapText(sanitizeTerminalText(block.text), W - 4).forEach((line, i) => {
        lines.push(paint(RED, (i === 0 ? '  ! ' : '    ') + line));
      });
    }
  }
  if (view.running && view.draft) {
    blank();
    for (const line of wrapText(sanitizeTerminalText(view.draft), W)) lines.push(line);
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

export function renderScreen({
  view,
  width = 100,
  height = 30,
  input = { text: '', cursor: 0 },
  approval = null,
  scroll = 0,
  spinner = 0,
  version = VERSION,
  providerLabel = '',
  sessionLabel = '',
}) {
  const W = Math.max(24, Math.floor(width));
  const H = Math.max(6, Math.floor(height));
  const lines = new Array(H).fill('');
  const cleanVersion = sanitizeTerminalText(version, { singleLine: true });
  const cleanProvider = sanitizeTerminalText(providerLabel, { singleLine: true });
  const cleanSession = sanitizeTerminalText(sessionLabel, { singleLine: true });
  const headerText = ` jjh ${cleanVersion}${cleanProvider ? `  ·  ${cleanProvider}` : ''}${cleanSession ? `  ·  ${cleanSession}` : ''}`;
  lines[0] = paint(`${INVERSE};${BOLD}`, padEndWidth(truncate(headerText, W), W));

  const bodyBottom = approval ? H - 4 : H - 3; // rows 1..bodyBottom-1 hold the transcript
  const bodyHeight = Math.max(1, bodyBottom - 1);
  const body = renderBody(view, W);
  const maxScroll = Math.max(0, body.length - bodyHeight);
  const offset = Math.min(Math.max(0, scroll), maxScroll);
  const end = body.length - offset;
  const start = Math.max(0, end - bodyHeight);
  const visible = body.slice(start, end);
  for (let i = 0; i < visible.length; i++) lines[1 + i] = visible[i];

  if (approval) {
    lines[H - 4] = paint(`${BOLD};${YELLOW}`, ' ' + padEndWidth(truncate(describeApproval(approval), W - 1), W - 1));
  }

  // Input row: keep the cursor in view by display width, scrolling horizontally when needed.
  const available = W - 2;
  const chars = [...input.text].map((ch) => (ch === '\t' ? ' ' : ch));
  const cursor = Math.min(Math.max(0, input.cursor), chars.length);
  const widths = chars.map((ch) => charWidth(ch));
  let windowStart = 0;
  let beforeCursor = 0;
  for (let i = 0; i < cursor; i++) beforeCursor += widths[i];
  while (windowStart < cursor && beforeCursor > available) {
    beforeCursor -= widths[windowStart];
    windowStart += 1;
  }
  let windowEnd = windowStart;
  let used = 0;
  while (windowEnd < chars.length && used + widths[windowEnd] <= available) {
    used += widths[windowEnd];
    windowEnd += 1;
  }
  const visibleInput = sanitizeTerminalText(chars.slice(windowStart, windowEnd).join(''), { singleLine: true });
  lines[H - 2] = paint(`${BOLD};${MAGENTA}`, '❯ ') + visibleInput;
  const cursorCol = Math.min(W, 3 + beforeCursor);

  const usage = view.usage;
  const left = view.running ? `${SPINNER[Math.abs(spinner) % SPINNER.length]} working… (Ctrl+C abort)` : ' ready';
  const right = `turn ${view.turn} step ${view.step} · in ${usage.input} out ${usage.output}${usage.cacheRead ? ` cache ${usage.cacheRead}` : ''} · /help `;
  const gap = Math.max(1, W - displayWidth(left) - displayWidth(right));
  const statusText = padEndWidth(truncate(`${left}${' '.repeat(gap)}${right}`, W), W);
  lines[H - 1] = paint(`${INVERSE};${DIM}`, statusText);

  return { lines, cursorRow: H - 1, cursorCol, scroll: offset, maxScroll };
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
  let spinner = 0;
  let pendingApproval = null; // { req, resolve }
  let controller = null;
  let activeRun = null;
  let lastOk = true;
  let renderTimer = null;
  let finished = false;
  let finalized = false;
  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const enterScreen = () => {
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
    stdin.resume?.();
    stdin.setEncoding?.('utf8');
    stdout.write(`${ESC}?1049h${ESC}?25l${ESC}2J${ESC}H`);
  };
  let screenEntered = false;
  const leaveScreen = () => {
    if (!screenEntered) return;
    screenEntered = false;
    stdout.write(`${RESET}${ESC}?25h${ESC}?1049l`);
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
    stdin.pause?.();
  };

  const sessionInfo = () => {
    const header = runtime?.session?.header ?? {};
    const workspace = String(header.workspaceRoot ?? '').replace(/\/+$/, '');
    const folder = workspace.split('/').filter(Boolean).at(-1) ?? workspace;
    const id = String(header.sessionId ?? '').slice(0, 8);
    return [folder, id && `session ${id}`].filter(Boolean).join(' · ');
  };

  const render = () => {
    if (finished || !screenEntered) return;
    const W = width();
    const H = height();
    const providerLabel = options.model && options.provider
      ? `${options.provider}:${options.model}`
      : (options.provider ?? '');
    const screen = renderScreen({
      view,
      width: W,
      height: H,
      input,
      approval: pendingApproval?.req ?? null,
      scroll,
      spinner,
      providerLabel,
      sessionLabel: sessionInfo(),
    });
    scroll = screen.scroll;
    let frame = `${ESC}H`;
    screen.lines.forEach((line, i) => {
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
  const askApproval = (req) =>
    new Promise((resolve) => {
      pendingApproval = { req, resolve };
      render();
    });

  if (!runtime) {
    const mode = opts['permission-mode'] ?? options.permissionMode ?? 'default';
    options.approvalPrompt = async (req) => {
      if (mode === 'plan') return 'deny';
      if (req.tier === 'write' && (opts.yes || opts['auto-write'] || mode === 'bypass' || mode === 'acceptEdits')) {
        return 'allow_tool';
      }
      if ((req.tier === 'process' || req.tier === 'network') && (opts.yes || opts['auto-exec'] || mode === 'bypass')) {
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

  const completeShutdown = (code) => {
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
    resolveExit(validation.ok ? code : 1);
  };

  const shutdown = (code) => {
    if (finished) return;
    finished = true;
    if (pendingApproval) {
      const pending = pendingApproval;
      pendingApproval = null;
      pending.resolve('deny');
    }
    controller?.abort();
    if (timer) clearInterval(timer);
    if (renderTimer) clearTimeout(renderTimer);
    stdin.removeListener?.('data', onData);
    stdin.removeListener?.('end', onEnd);
    stdout.removeListener?.('resize', requestRender);
    proc.removeListener?.('SIGTERM', onSigterm);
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

  const executeCommand = (name) => {
    if (name === '/help') {
      for (const line of HELP_LINES) view.blocks.push({ role: 'info', text: line });
    } else if (name === '/session') {
      view.blocks.push({ role: 'info', text: runtime.session.path });
    } else if (name === '/clear') {
      view.blocks = [];
    } else {
      view.blocks.push({ role: 'info', text: `unknown command ${name} — ${HELP_LINES[0]}` });
    }
    render();
    return true;
  };

  const submit = (raw) => {
    const text = raw.trim();
    if (view.running || finished) return;
    if (!text) {
      render();
      return;
    }
    const name = text.split(/\s+/)[0].toLowerCase();
    if (name === '/exit' || name === '/quit' || name === '/q') {
      shutdown(lastOk ? 0 : 1);
      return;
    }
    if (text.startsWith('/')) {
      executeCommand(name);
      input.text = '';
      input.cursor = 0;
      history.push(text);
      historyIndex = history.length;
      return;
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
        const result = await runtime.run({ text, signal: controller.signal, seal: false });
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
        view.draftTools = [];
        if (activeRun === runPromise) activeRun = null;
        render();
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
  };

  const onKey = (key) => {
    if (pendingApproval) {
      if (key.key === 'ctrl-c') {
        const pending = pendingApproval;
        pendingApproval = null;
        pending.resolve('deny');
        controller?.abort();
        render();
        return;
      }
      const choice = approvalChoice(key, pendingApproval.req);
      if (choice !== undefined) {
        const pending = pendingApproval;
        pendingApproval = null;
        pending.resolve(choice);
        render();
      }
      return;
    }
    if (key.key === 'ctrl-c') {
      if (view.running && controller) {
        controller.abort();
      } else {
        shutdown(lastOk ? 0 : 1);
      }
      return;
    }
    if (key.key === 'ctrl-d') {
      if (!input.text && !view.running) shutdown(lastOk ? 0 : 1);
      return;
    }
    if (key.key === 'enter') {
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
    } else if (key.key === 'delete') {
      const list = chars();
      if (input.cursor < list.length) {
        list.splice(input.cursor, 1);
        input.text = list.join('');
      }
    } else if (key.key === 'left') {
      input.cursor = Math.max(0, input.cursor - 1);
    } else if (key.key === 'right') {
      input.cursor = Math.min(chars().length, input.cursor + 1);
    } else if (key.key === 'home' || key.key === 'kill-start') {
      if (key.key === 'kill-start') {
        const list = chars();
        list.splice(0, input.cursor);
        input.text = list.join('');
      }
      input.cursor = 0;
    } else if (key.key === 'end' || key.key === 'kill-end') {
      const list = chars();
      if (key.key === 'kill-end') input.text = list.slice(0, input.cursor).join('');
      input.cursor = chars().length;
    } else if (key.key === 'kill-word') {
      const list = chars();
      let i = input.cursor;
      while (i > 0 && /\s/.test(list[i - 1])) i -= 1;
      while (i > 0 && !/\s/.test(list[i - 1])) i -= 1;
      list.splice(i, input.cursor - i);
      input.text = list.join('');
      input.cursor = i;
    } else if (key.key === 'up' || key.key === 'down') {
      if (!view.running) browseHistory(key.key);
    } else if (key.key === 'pageup') {
      scroll += Math.max(1, Math.floor(height() / 2));
    } else if (key.key === 'pagedown') {
      scroll = Math.max(0, scroll - Math.max(1, Math.floor(height() / 2)));
    }
    render();
  };

  const onData = (chunk) => {
    for (const key of parseKeys(chunk)) {
      if (finished) break;
      onKey(key);
    }
  };
  const onEnd = () => shutdown(lastOk ? 0 : 1);
  const onSigterm = () => {
    controller?.abort();
    shutdown(143);
  };

  enterScreen();
  screenEntered = true;
  stdin.on('data', onData);
  stdin.on('end', onEnd);
  stdout.on?.('resize', requestRender);
  proc.on?.('SIGTERM', onSigterm);
  timer = setInterval(() => {
    if (view.running && !finished) {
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
      leaveScreen();
    }
  }
}
