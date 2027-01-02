// Config-driven lifecycle hooks (`pre-tool`, `post-tool`, `on-stop`).
// Argv-only (never invokes a shell), confined to workspaceRoot with minimal childEnv (zero LLM API keys),
// redacted output, bounded timeouts, and replay-safe `hook/run` session audit events.
import { spawn } from 'node:child_process';

export const USER_HOOK_EVENTS = Object.freeze(['pre-tool', 'post-tool', 'on-stop']);

const EVENT_ALIASES = new Map([
  ['pre-tool', 'pre-tool'],
  ['pretool', 'pre-tool'],
  ['pre_tool', 'pre-tool'],
  ['post-tool', 'post-tool'],
  ['posttool', 'post-tool'],
  ['post_tool', 'post-tool'],
  ['on-stop', 'on-stop'],
  ['onstop', 'on-stop'],
  ['on_stop', 'on-stop'],
]);

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_TIMEOUT_MS = 60000;
const MAX_OUTPUT_BYTES = 8192;

export function emptyUserHooks() {
  return { 'pre-tool': [], 'post-tool': [], 'on-stop': [] };
}

export function validateUserHooks(value, makeError = (msg) => new Error(msg)) {
  let parsed = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch (err) {
      throw makeError(`hooks must be a JSON object: ${err.message}`);
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw makeError('hooks must be an object mapping event names (pre-tool, post-tool, on-stop) to hook arrays');
  }
  const out = emptyUserHooks();
  for (const [rawEvent, list] of Object.entries(parsed)) {
    const event = EVENT_ALIASES.get(String(rawEvent).trim().toLowerCase());
    if (!event) {
      throw makeError(`unknown hook event "${rawEvent}" (allowed: ${USER_HOOK_EVENTS.join(', ')})`);
    }
    if (!Array.isArray(list)) {
      throw makeError(`hooks["${rawEvent}"] must be an array of hook definitions`);
    }
    list.forEach((raw, idx) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw makeError(`hooks.${event}[${idx}] must be an object with an argv array`);
      }
      if (raw.disabled === true) {
        out[event].push({
          name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 64) : `${event}-${idx + 1}`,
          disabled: true,
        });
        return;
      }
      if (!Array.isArray(raw.argv) || raw.argv.length === 0 || !raw.argv.every((a) => typeof a === 'string' && a.length > 0)) {
        throw makeError(`hooks.${event}[${idx}].argv must be a non-empty array of strings (argv-only, no shell)`);
      }
      if (raw.name !== undefined && (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 64)) {
        throw makeError(`hooks.${event}[${idx}].name must be a non-empty string (<= 64 chars)`);
      }
      if (
        raw.tools !== undefined &&
        (!Array.isArray(raw.tools) || raw.tools.length === 0 || !raw.tools.every((t) => typeof t === 'string' && t.trim()))
      ) {
        throw makeError(`hooks.${event}[${idx}].tools must be a non-empty array of tool names/patterns`);
      }
      if (
        raw.paths !== undefined &&
        (!Array.isArray(raw.paths) || raw.paths.length === 0 || !raw.paths.every((p) => typeof p === 'string' && p.trim()))
      ) {
        throw makeError(`hooks.${event}[${idx}].paths must be a non-empty array of glob patterns`);
      }
      if (raw.timeoutMs !== undefined && (!Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0 || raw.timeoutMs > MAX_TIMEOUT_MS)) {
        throw makeError(`hooks.${event}[${idx}].timeoutMs must be a positive number <= ${MAX_TIMEOUT_MS}`);
      }
      if (raw.blocking !== undefined && typeof raw.blocking !== 'boolean') {
        throw makeError(`hooks.${event}[${idx}].blocking must be a boolean`);
      }
      if (raw.injectOutput !== undefined && typeof raw.injectOutput !== 'boolean') {
        throw makeError(`hooks.${event}[${idx}].injectOutput must be a boolean`);
      }
      out[event].push({
        name: raw.name ? raw.name.trim() : `${event}-${idx + 1}`,
        argv: [...raw.argv],
        ...(raw.tools ? { tools: raw.tools.map((t) => t.trim()) } : {}),
        ...(raw.paths ? { paths: raw.paths.map((p) => p.trim()) } : {}),
        timeoutMs: raw.timeoutMs ? Math.floor(raw.timeoutMs) : DEFAULT_TIMEOUT_MS,
        blocking: raw.blocking ?? (event === 'pre-tool'),
        injectOutput: raw.injectOutput ?? false,
      });
    });
  }
  return out;
}

export function mergeUserHooks(globalHooks, workspaceHooks) {
  const out = emptyUserHooks();
  for (const event of USER_HOOK_EVENTS) {
    out[event] = [
      ...(Array.isArray(globalHooks?.[event]) ? globalHooks[event] : []),
      ...(Array.isArray(workspaceHooks?.[event]) ? workspaceHooks[event] : []),
    ];
  }
  return out;
}

export function countEnabledHooks(hooks) {
  if (!hooks) return 0;
  let count = 0;
  for (const event of USER_HOOK_EVENTS) {
    for (const h of hooks[event] ?? []) {
      if (h && !h.disabled) count++;
    }
  }
  return count;
}

function globToRegExp(pattern) {
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re);
}

export function matchGlob(pattern, value) {
  const normalized = String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  const pat = String(pattern ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!pat) return false;
  return globToRegExp(pat).test(normalized);
}

function hookMatches(hook, payload) {
  if (!hook || hook.disabled) return false;
  if (Array.isArray(hook.tools) && hook.tools.length > 0) {
    const tool = String(payload.tool ?? '');
    if (!tool || !hook.tools.some((pat) => matchGlob(pat, tool))) return false;
  }
  if (Array.isArray(hook.paths) && hook.paths.length > 0) {
    const path = String(payload.path ?? '');
    if (!path || !hook.paths.some((pat) => matchGlob(pat, path))) return false;
  }
  return true;
}

export const HOOK_PLACEHOLDER = /\{(tool|path|event|stopReason|workspace|sessionId)\}/g;

// Per-token template expansion (never shell-interpolated).
function expandArgv(argv, vars) {
  return argv.map((token) =>
    token.replace(HOOK_PLACEHOLDER, (_, key) => String(vars[key] ?? '')),
  );
}

function runSpawn({ argv, cwd, env, timeoutMs, signal, spawnFn = spawn }) {
  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    let child;
    try {
      child = spawnFn(argv[0], argv.slice(1), {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (err) {
      resolve({
        ok: false,
        exitCode: null,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - start,
        stdout: '',
        stderr: '',
        error: err?.message ?? String(err),
      });
      return;
    }

    const finish = (extra) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve({
        durationMs: Date.now() - start,
        stdout,
        stderr,
        timedOut,
        aborted,
        ...extra,
      });
    };

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      const hard = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }, 500);
      hard.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener?.('abort', onAbort, { once: true });
    }

    child.stdout?.on?.('data', (chunk) => {
      if (Buffer.byteLength(stdout) < MAX_OUTPUT_BYTES) {
        stdout += String(chunk);
      }
    });
    child.stderr?.on?.('data', (chunk) => {
      if (Buffer.byteLength(stderr) < MAX_OUTPUT_BYTES) {
        stderr += String(chunk);
      }
    });
    child.on('error', (err) => {
      finish({ ok: false, exitCode: null, error: err?.message ?? String(err) });
    });
    child.on('close', (code, sig) => {
      const ok = !timedOut && !aborted && code === 0 && !sig;
      finish({
        ok,
        exitCode: code,
        error: timedOut
          ? `hook timed out after ${timeoutMs}ms`
          : aborted
            ? 'hook aborted'
            : sig
              ? `hook killed by signal ${sig}`
              : null,
      });
    });
  });
}

export function createUserHookRunner({ hooks, config, session, redactor, spawnFn = spawn } = {}) {
  const table = hooks ?? emptyUserHooks();

  return {
    hasHooks(event) {
      return Array.isArray(table[event]) && table[event].some((h) => h && !h.disabled);
    },

    async run(event, payload = {}, { signal } = {}) {
      const candidates = (table[event] ?? []).filter((h) => hookMatches(h, payload));
      if (candidates.length === 0) {
        return { blocked: false, results: [], feedback: [] };
      }

      const sessionId = session?.header?.sessionId ?? '';
      const vars = {
        event,
        tool: payload.tool ?? '',
        path: payload.path ?? '',
        stopReason: payload.stopReason ?? '',
        workspace: config.workspaceRoot ?? '',
        sessionId,
      };
      const results = [];
      const feedback = [];

      for (const hook of candidates) {
        const argv = expandArgv(hook.argv, vars);
        const env = {
          ...(config.childEnv ?? {}),
          JJH_HOOK_EVENT: event,
          JJH_HOOK_NAME: hook.name,
          JJH_WORKSPACE: config.workspaceRoot ?? '',
          JJH_SESSION_ID: sessionId,
          ...(payload.tool ? { JJH_HOOK_TOOL: String(payload.tool) } : {}),
          ...(payload.path ? { JJH_HOOK_PATH: String(payload.path) } : {}),
          ...(payload.stopReason ? { JJH_HOOK_STOP_REASON: String(payload.stopReason) } : {}),
          ...(payload.ok !== undefined ? { JJH_HOOK_TOOL_OK: String(Boolean(payload.ok)) } : {}),
        };

        const res = await runSpawn({
          argv,
          cwd: config.workspaceRoot,
          env,
          timeoutMs: hook.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          signal,
          spawnFn,
        });

        const safeStdout = (redactor ? redactor.redactString(res.stdout) : res.stdout).slice(0, 2000).trim();
        const safeStderr = (redactor ? redactor.redactString(res.stderr) : res.stderr).slice(0, 2000).trim();
        const blocked = Boolean(!res.ok && hook.blocking);

        const record = {
          event,
          name: hook.name,
          argv,
          tool: payload.tool ?? null,
          path: payload.path ?? null,
          ok: res.ok,
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          aborted: res.aborted,
          blocked,
          durationMs: res.durationMs,
          stdout: safeStdout,
          stderr: safeStderr,
          error: res.error ?? null,
        };
        results.push(record);
        session?.append?.('hook/run', record);

        const combined = [safeStderr, safeStdout, res.error].filter(Boolean).join('\n').trim();
        if (!res.ok) {
          feedback.push(`hook "${hook.name}" (${event}) failed${res.exitCode != null ? ` (exit ${res.exitCode})` : ''}${combined ? `: ${combined}` : ''}`);
        } else if (hook.injectOutput && combined) {
          feedback.push(`hook "${hook.name}" (${event}): ${combined}`);
        }

        if (blocked && event === 'pre-tool') {
          return {
            blocked: true,
            hook: hook.name,
            message: feedback.at(-1) ?? `blocked by pre-tool hook "${hook.name}"`,
            results,
            feedback,
          };
        }
      }

      const blocked = results.some((r) => r.blocked);
      return {
        blocked,
        hook: results.find((r) => r.blocked)?.name ?? null,
        message: blocked ? (feedback.at(-1) ?? `blocked by ${event} hook`) : null,
        results,
        feedback,
      };
    },
  };
}
