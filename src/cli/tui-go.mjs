// Bridge between the Node runtime/session and the Go Bubble Tea frontend (tui/).
// Node owns the session log, turns, commands, approvals and sealing; the Go binary owns the terminal
// (Bubble Tea rendering, key parsing, input editing, scroll/history) and talks JSON lines over fd 3/4.
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../runtime/wire.mjs';
import { validateReplay } from '../session/derive.mjs';
import { applyDelta, classicClassify, createView, ingestEvent } from './tui.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const HELP_LINES = [
  'commands: /help  /session  /clear  /exit  /quit',
  'keys: Enter send  ·  PgUp/PgDn scroll  ·  Up/Down history  ·  Ctrl+C abort/exit  ·  Ctrl+D exit',
];

const GO_ARCH = { x64: 'amd64', arm64: 'arm64' };
const BUNDLED_GOOS = new Set(['darwin', 'linux']);

export function bundledTuiBinaryName(platform = process.platform, arch = process.arch) {
  const goarch = GO_ARCH[arch];
  if (!goarch || !BUNDLED_GOOS.has(platform)) return null;
  return `jjh-tui-${platform}-${goarch}`;
}

export function goTuiBinaryPath() {
  const name = bundledTuiBinaryName();
  if (name) {
    const bundled = fileURLToPath(new URL(`../../tui/bin/${name}`, import.meta.url));
    if (existsSync(bundled)) return bundled;
  }
  return fileURLToPath(new URL('../../tui/jjh-tui', import.meta.url));
}

export function goTuiAvailable(binary = goTuiBinaryPath()) {
  return existsSync(binary);
}

function viewSnapshot(view) {
  return {
    blocks: view.blocks,
    draft: view.draft,
    draftTools: view.draftTools.filter(Boolean),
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
  const stdio = realTty
    ? ['inherit', 'inherit', 'pipe', 'pipe', 'pipe']
    : ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'];
  const child = spawn(binary, [], { stdio });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });

  const toGo = child.stdio[3];
  const fromGo = child.stdio[4];
  const view = createView();
  let pendingApproval = null;
  let controller = null;
  let lastOk = true;
  let finished = false;
  let snapshotTimer = null;
  let finalCode = 0;
  let footer = '';
  let protoBuf = '';
  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const send = (msg) => {
    if (toGo.destroyed || toGo.writableEnded) return;
    try {
      toGo.write(`${JSON.stringify(msg)}\n`);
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
    options.approvalPrompt = async (req) => {
      if (req.tier === 'write' && (opts.yes || opts['auto-write'])) return 'allow_tool';
      if ((req.tier === 'process' || req.tier === 'network') && (opts.yes || opts['auto-exec'])) return 'allow_once';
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
    if (finished) return finalCode;
    finished = true;
    if (pendingApproval) {
      const pending = pendingApproval;
      pendingApproval = null;
      pending.resolve('deny');
    }
    if (snapshotTimer) {
      clearTimeout(snapshotTimer);
      snapshotTimer = null;
    }
    detachInput();
    proc.removeListener?.('SIGTERM', onSigterm);
    if (!opts['no-seal']) {
      try {
        runtime.session.seal();
      } catch {
        /* sealing a damaged log must not hang the exit */
      }
    }
    const validation = validateReplay(runtime.session.entries());
    footer = `\njjh session ${runtime.session.path}  ·  ${runtime.session.events.length} events  ·  validation ${validation.ok ? 'OK' : 'FAILED'}\n`;
    finalCode = validation.ok ? requestedCode : 1;
    return finalCode;
  };

  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    if (!realTty) {
      io.stdin.setRawMode?.(false);
      io.stdin.pause?.();
    }
    io.stdout.write(footer);
    resolveExit(finalCode);
  };

  const shutdown = (requestedCode) => {
    if (finished) return;
    const code = finalize(requestedCode);
    send({ type: 'quit', code });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish();
    }, 2000);
    timer.unref?.();
  };

  const submit = (raw) => {
    const text = raw.trim();
    if (view.running) return;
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
    (async () => {
      try {
        const result = await runtime.run({ text, signal: controller.signal, seal: false });
        lastOk = classicClassify(result);
      } catch (err) {
        lastOk = false;
        view.blocks.push({ role: 'error', text: `error: ${err?.message ?? err}${err?.code ? ` (${err.code})` : ''}` });
      } finally {
        view.running = false;
        controller = null;
        view.draft = '';
        view.draftTools = [];
        flushSnapshot();
      }
    })();
  };

  const onApproval = (decision) => {
    if (!pendingApproval) return;
    const pending = pendingApproval;
    pendingApproval = null;
    pending.resolve(decision);
    flushSnapshot();
  };

  const onGoMessage = (msg) => {
    switch (msg?.type) {
      case 'submit':
        submit(String(msg.text ?? ''));
        break;
      case 'approval':
        onApproval(String(msg.decision ?? 'deny'));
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

  fromGo.setEncoding?.('utf8');
  fromGo.on('data', (chunk) => {
    protoBuf += chunk;
    let idx;
    while ((idx = protoBuf.indexOf('\n')) >= 0) {
      const line = protoBuf.slice(0, idx).trim();
      protoBuf = protoBuf.slice(idx + 1);
      if (!line) continue;
      try {
        onGoMessage(JSON.parse(line));
      } catch {
        /* ignore malformed protocol lines */
      }
    }
  });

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
  child.stdio[2].on('data', (chunk) => io.stderr?.write?.(chunk));
  proc.on?.('SIGTERM', onSigterm);
  child.on('close', (code, signal) => {
    if (!finished) {
      const base = lastOk && !signal && (code === null || code === 0) ? 0 : 1;
      finalize(base);
    }
    finish();
  });

  flushSnapshot();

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
    }
  }
}
