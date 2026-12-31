// Bridge between the Node runtime/session and the Go Bubble Tea frontend (tui/).
// Node owns the session log, turns, commands, approvals and sealing; the Go binary owns the terminal
// (Bubble Tea rendering, key parsing, input editing, scroll/history) and talks JSON lines to Node
// over a token-authenticated loopback TCP socket, which works on Linux, macOS and Windows.
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../runtime/wire.mjs';
import { validateReplay } from '../session/derive.mjs';
import { applyDelta, classicClassify, createView, ingestEvent, sanitizeTerminalText } from './tui.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const HELP_LINES = [
  'commands: /help  /session  /clear  /exit  /quit',
  'keys: Enter send  ·  PgUp/PgDn scroll  ·  Up/Down history  ·  Ctrl+C abort/exit  ·  Ctrl+D exit',
];
// Idempotent escape sequences to undo Bubble Tea's terminal modes if the child is killed without cleanup.
export const RESTORE_TERMINAL_SEQ = '\x1b[0m\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?25h\x1b[?1049l';

const GO_ARCH = { x64: 'amd64', arm64: 'arm64' };
const GO_PLATFORM = { darwin: 'darwin', linux: 'linux', win32: 'windows' };

export function bundledTuiBinaryName(platform = process.platform, arch = process.arch) {
  const goos = GO_PLATFORM[platform];
  const goarch = GO_ARCH[arch];
  if (!goos || !goarch) return null;
  return `jjh-tui-${goos}-${goarch}${goos === 'windows' ? '.exe' : ''}`;
}

export function goTuiBinaryPath() {
  const name = bundledTuiBinaryName();
  if (name) {
    const bundled = fileURLToPath(new URL(`../../tui/bin/${name}`, import.meta.url));
    if (existsSync(bundled)) return bundled;
  }
  const devNames = process.platform === 'win32' ? ['jjh-tui.exe', 'jjh-tui'] : ['jjh-tui'];
  for (const devName of devNames) {
    const dev = fileURLToPath(new URL(`../../tui/${devName}`, import.meta.url));
    if (existsSync(dev)) return dev;
  }
  return fileURLToPath(new URL(`../../tui/${devNames[0]}`, import.meta.url));
}

export function goTuiAvailable(binary = goTuiBinaryPath()) {
  return existsSync(binary);
}

export const MAX_SNAPSHOT_BLOCKS = 200;
export const MAX_SNAPSHOT_TEXT = 16_000;
export const MAX_SNAPSHOT_DRAFT = 16_000;
export const MAX_SNAPSHOT_DRAFT_TOOLS = 32;
export const MAX_SNAPSHOT_ARGS = 4_000;
export const MAX_PROTOCOL_LINE_BYTES = 1_048_576;
export const HANDSHAKE_TIMEOUT_MS = 10_000;

export function tokensMatch(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function boundText(value, max) {
  if (typeof value !== 'string' || value.length <= max) return value;
  return `${value.slice(0, max)}…[${value.length} chars]`;
}

function boundBlock(block) {
  if (!block || typeof block !== 'object') return block;
  const out = { ...block };
  if ('text' in out) out.text = boundText(out.text, MAX_SNAPSHOT_TEXT);
  if ('summary' in out) out.summary = boundText(out.summary, MAX_SNAPSHOT_TEXT);
  if ('detail' in out) out.detail = boundText(out.detail, MAX_SNAPSHOT_TEXT);
  if ('argsRaw' in out) out.argsRaw = boundText(out.argsRaw, MAX_SNAPSHOT_ARGS);
  return out;
}

export function viewSnapshot(view) {
  const allBlocks = Array.isArray(view.blocks) ? view.blocks : [];
  let blocks;
  if (allBlocks.length > MAX_SNAPSHOT_BLOCKS) {
    const kept = MAX_SNAPSHOT_BLOCKS - 1;
    const omitted = allBlocks.length - kept;
    blocks = [{ role: 'info', text: `…[${omitted} earlier blocks omitted]` }, ...allBlocks.slice(-kept).map(boundBlock)];
  } else {
    blocks = allBlocks.map(boundBlock);
  }
  const allTools = Array.isArray(view.draftTools) ? view.draftTools.filter(Boolean) : [];
  const draftTools = allTools.slice(-MAX_SNAPSHOT_DRAFT_TOOLS).map((tool) => ({
    ...tool,
    argsRaw: boundText(tool.argsRaw, MAX_SNAPSHOT_ARGS),
  }));
  return {
    blocks,
    draft: boundText(view.draft, MAX_SNAPSHOT_DRAFT),
    draftTools,
    running: view.running,
    turn: view.turn,
    step: view.step,
    stopReason: view.stopReason,
    usage: view.usage,
  };
}

export async function runGoTui({
  options,
  opts = {},
  io,
  runtime: injected = null,
  binary = goTuiBinaryPath(),
  spawn = nodeSpawn,
}) {
  const realTty = io.stdin === process.stdin && io.stdout === process.stdout;
  const proc = io.process ?? process;
  const token = randomBytes(16).toString('hex');
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const stdio = realTty ? ['inherit', 'inherit', 'pipe'] : ['pipe', 'pipe', 'pipe'];
  const child = spawn(binary, ['--protocol-addr', `127.0.0.1:${port}`], {
    stdio,
    env: { ...proc.env, JJH_PROTOCOL_TOKEN: token },
  });
  try {
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
  } catch (err) {
    server.close();
    throw err;
  }

  let socket = null;
  let protoBuf = '';
  let droppingLine = false;
  let onGoMessage = null;
  const queued = [];
  const handleSocketChunk = (chunk) => {
    let data = String(chunk);
    if (droppingLine) {
      const nl = data.indexOf('\n');
      if (nl < 0) return;
      droppingLine = false;
      data = data.slice(nl + 1);
    }
    protoBuf += data;
    let idx;
    while ((idx = protoBuf.indexOf('\n')) >= 0) {
      const line = protoBuf.slice(0, idx).trim();
      protoBuf = protoBuf.slice(idx + 1);
      if (!line || line.length > MAX_PROTOCOL_LINE_BYTES) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (onGoMessage) onGoMessage(msg);
      else queued.push(msg);
    }
    if (protoBuf.length > MAX_PROTOCOL_LINE_BYTES) {
      protoBuf = '';
      droppingLine = true;
    }
  };

  const handshake = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.on('connection', (conn) => {
      if (socket) {
        conn.destroy();
        return;
      }
      let helloBuf = '';
      conn.setEncoding?.('utf8');
      conn.setTimeout?.(5000, () => conn.destroy());
      conn.on('error', () => {});
      const onHello = (chunk) => {
        helloBuf += chunk;
        const idx = helloBuf.indexOf('\n');
        if (idx < 0) {
          if (helloBuf.length > MAX_PROTOCOL_LINE_BYTES) conn.destroy();
          return;
        }
        const line = helloBuf.slice(0, idx).trim();
        const rest = helloBuf.slice(idx + 1);
        if (line.length > MAX_PROTOCOL_LINE_BYTES) {
          conn.destroy();
          return;
        }
        let msg = null;
        try {
          msg = JSON.parse(line);
        } catch {
          /* malformed hello */
        }
        if (!msg || msg.type !== 'hello' || !tokensMatch(token, msg.token)) {
          conn.destroy();
          return;
        }
        conn.setTimeout?.(0);
        conn.removeListener('data', onHello);
        socket = conn;
        server.close();
        conn.on('data', handleSocketChunk);
        if (rest) handleSocketChunk(rest);
        resolve();
      };
      conn.on('data', onHello);
    });
  });
  const exitedEarly = new Promise((_, reject) => {
    child.once('close', (code, signal) => {
      reject(new Error(`Go TUI exited before protocol handshake (code=${code ?? 'null'}, signal=${signal ?? 'null'})`));
    });
    child.once('error', reject);
  });
  let handshakeTimer;
  const handshakeTimedOut = new Promise((_, reject) => {
    handshakeTimer = setTimeout(() => {
      reject(new Error(`Go TUI protocol handshake timed out after ${HANDSHAKE_TIMEOUT_MS}ms`));
    }, HANDSHAKE_TIMEOUT_MS);
    handshakeTimer.unref?.();
  });
  try {
    await Promise.race([handshake, exitedEarly, handshakeTimedOut]);
  } catch (err) {
    server.close();
    socket?.destroy();
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    throw err;
  } finally {
    clearTimeout(handshakeTimer);
  }

  const view = createView();
  let pendingApproval = null;
  let controller = null;
  let activeRun = null;
  let lastOk = true;
  let finished = false;
  let finalized = false;
  let childClosed = false;
  let childSignal = null;
  let forcedKill = false;
  let snapshotTimer = null;
  let shutdownTimer = null;
  let finalCode = 0;
  let footer = '';
  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const send = (msg) => {
    if (!socket || socket.destroyed || socket.writableEnded) return;
    try {
      socket.write(`${JSON.stringify(msg)}\n`);
    } catch {
      /* the child is gone; the close handler resolves the exit */
    }
  };

  const sessionInfo = () => {
    const header = runtime?.session?.header ?? {};
    const workspace = String(header.workspaceRoot ?? '').replace(/\/+$/, '');
    const folder = workspace.split('/').filter(Boolean).at(-1) ?? workspace;
    const id = String(header.sessionId ?? '').slice(0, 8);
    return [folder, id && `session ${id}`].filter(Boolean).join(' · ');
  };

  const snapshot = () => {
    const providerLabel =
      options.model && options.provider ? `${options.provider}:${options.model}` : (options.provider ?? '');
    const msg = {
      type: 'snapshot',
      version: VERSION,
      providerLabel,
      sessionLabel: sessionInfo(),
      view: viewSnapshot(view),
      approval: pendingApproval?.req ?? null,
    };
    if (!realTty) {
      msg.width = Number(io.stdout.columns) || 0;
      msg.height = Number(io.stdout.rows) || 0;
    }
    return msg;
  };

  const flushSnapshot = () => {
    if (finished) return;
    if (snapshotTimer) {
      clearTimeout(snapshotTimer);
      snapshotTimer = null;
    }
    send(snapshot());
  };

  const scheduleSnapshot = () => {
    if (finished || snapshotTimer) return;
    snapshotTimer = setTimeout(() => {
      snapshotTimer = null;
      if (!finished) send(snapshot());
    }, 16);
    snapshotTimer.unref?.();
  };

  let runtime = injected;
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
      return new Promise((resolve) => {
        pendingApproval = { req, resolve };
        flushSnapshot();
      });
    };
    options.onStreamDelta = (delta) => {
      applyDelta(view, delta);
      if (view.running) scheduleSnapshot();
    };
    try {
      runtime = createRuntime(options);
    } catch (err) {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      server.close();
      socket?.destroy();
      throw err;
    }
  }
  for (const event of runtime.session.events) ingestEvent(view, event);
  runtime.session.subscribe((event) => {
    ingestEvent(view, event);
    scheduleSnapshot();
  });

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
    flushSnapshot();
  };

  const finalize = (requestedCode) => {
    if (finalized) return finalCode;
    finalized = true;
    if (!opts['no-seal']) {
      try {
        runtime.session.seal();
      } catch {
        /* sealing a damaged log must not hang the exit */
      }
    }
    const validation = validateReplay(runtime.session.entries());
    const safePath = sanitizeTerminalText(runtime.session.path, { singleLine: true });
    footer = `\njjh session ${safePath}  ·  ${runtime.session.events.length} events  ·  validation ${validation.ok ? 'OK' : 'FAILED'}\n`;
    finalCode = validation.ok ? requestedCode : 1;
    return finalCode;
  };

  const beginShutdown = (requestedCode, onFinalized) => {
    if (finished) return;
    finished = true;
    if (pendingApproval) {
      const pending = pendingApproval;
      pendingApproval = null;
      pending.resolve('deny');
    }
    controller?.abort();
    if (snapshotTimer) {
      clearTimeout(snapshotTimer);
      snapshotTimer = null;
    }
    detachInput();
    proc.removeListener?.('SIGTERM', onSigterm);
    if (!activeRun) {
      onFinalized(finalize(requestedCode));
      return;
    }
    const sealTimer = setTimeout(() => onFinalized(finalize(requestedCode)), 2000);
    sealTimer.unref?.();
    activeRun.finally(() => {
      clearTimeout(sealTimer);
      onFinalized(finalize(requestedCode));
    });
  };

  let settled = false;
  const closeTransport = () => {
    try {
      socket?.destroy();
    } catch {
      /* already closed */
    }
    try {
      server.close();
    } catch {
      /* already closed */
    }
  };
  const finish = () => {
    if (settled) return;
    settled = true;
    if (shutdownTimer) {
      clearTimeout(shutdownTimer);
      shutdownTimer = null;
    }
    const abnormalExit = forcedKill || Boolean(childSignal);
    if (abnormalExit) {
      io.stdout.write(RESTORE_TERMINAL_SEQ);
      io.stdin.setRawMode?.(false);
      io.stdin.pause?.();
    } else if (!realTty) {
      io.stdin.setRawMode?.(false);
      io.stdin.pause?.();
    }
    io.stdout.write(footer);
    closeTransport();
    resolveExit(finalCode);
  };

  const shutdown = (requestedCode) => {
    beginShutdown(requestedCode, (code) => {
      if (childClosed) {
        finish();
        return;
      }
      send({ type: 'quit', code });
      shutdownTimer = setTimeout(() => {
        shutdownTimer = null;
        forcedKill = true;
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        finish();
      }, 2000);
      shutdownTimer.unref?.();
    });
  };

  const submit = (raw) => {
    const text = raw.trim();
    if (view.running || finished) return;
    if (!text) {
      flushSnapshot();
      return;
    }
    const name = text.split(/\s+/)[0].toLowerCase();
    if (name === '/exit' || name === '/quit' || name === '/q') {
      shutdown(lastOk ? 0 : 1);
      return;
    }
    if (text.startsWith('/')) {
      executeCommand(name);
      return;
    }
    view.running = true;
    view.stopReason = null;
    controller = new AbortController();
    flushSnapshot();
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
        flushSnapshot();
      }
    })();
    activeRun = runPromise;
  };

  const onApproval = (decision, abort = false) => {
    if (!pendingApproval) return;
    const pending = pendingApproval;
    pendingApproval = null;
    pending.resolve(decision);
    if (abort) controller?.abort();
    flushSnapshot();
  };

  onGoMessage = (msg) => {
    switch (msg?.type) {
      case 'submit':
        submit(String(msg.text ?? ''));
        break;
      case 'approval':
        onApproval(String(msg.decision ?? 'deny'), Boolean(msg.abort));
        break;
      case 'abort':
        controller?.abort();
        break;
      case 'exit':
        shutdown(lastOk ? 0 : 1);
        break;
      default:
        break;
    }
  };
  for (const msg of queued.splice(0)) onGoMessage(msg);

  const onInputData = (chunk) => {
    try {
      child.stdio[0].write(chunk);
    } catch {
      /* child exited */
    }
  };
  const onInputEnd = () => {
    try {
      child.stdio[0].end();
    } catch {
      /* child exited */
    }
  };
  const onResize = () => flushSnapshot();

  const detachInput = () => {
    io.stdin.removeListener?.('data', onInputData);
    io.stdin.removeListener?.('end', onInputEnd);
    io.stdout.removeListener?.('resize', onResize);
  };

  const onSigterm = () => {
    controller?.abort();
    shutdown(143);
  };

  if (!realTty) {
    io.stdin.setRawMode?.(true);
    io.stdin.resume?.();
    io.stdin.setEncoding?.('utf8');
    io.stdin.on?.('data', onInputData);
    io.stdin.on?.('end', onInputEnd);
    io.stdout.on?.('resize', onResize);
    child.stdio[1].on('data', (chunk) => io.stdout.write(chunk));
  }
  child.stdio[2].on('data', (chunk) => io.stderr?.write?.(sanitizeTerminalText(chunk)));
  proc.on?.('SIGTERM', onSigterm);
  child.on('close', (code, signal) => {
    childClosed = true;
    childSignal = signal ?? null;
    if (!finished) {
      const base = lastOk && !signal && (code === null || code === 0) ? 0 : 1;
      beginShutdown(base, () => finish());
      return;
    }
    if (finalized) finish();
  });

  flushSnapshot();
  if (options.initialPrompt) submit(options.initialPrompt);

  try {
    return await exited;
  } finally {
    detachInput();
    proc.removeListener?.('SIGTERM', onSigterm);
    if (!settled) {
      settled = true;
      if (!realTty) {
        io.stdin.setRawMode?.(false);
        io.stdin.pause?.();
      }
      closeTransport();
    }
  }
}
