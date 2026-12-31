// D2: Tools seam — schema-validated args, canonical JSON returns, typed errors, separate model/UI rendering.
import { canonicalJson } from '../session/canonical.mjs';

export class ToolError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.details = details;
  }
}

export const TOOL_CODES = {
  NOT_FOUND: 'TOOL_NOT_FOUND',
  INVALID_ARGS: 'TOOL_SCHEMA_INVALID',
  EXECUTION_FAILED: 'TOOL_EXECUTION_FAILED',
  ABORTED: 'TOOL_ABORTED',
};

export function validateSchema(schema, value, path = '$') {
  const errors = [];
  const walk = (s, v, p) => {
    if (!s) return;
    if (s.type === 'object') {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) {
        errors.push({ path: p, message: 'expected object' });
        return;
      }
      for (const req of s.required ?? []) {
        if (!(req in v)) errors.push({ path: `${p}.${req}`, message: 'is required' });
      }
      for (const [key, val] of Object.entries(v)) {
        const sub = s.properties?.[key];
        if (!sub) {
          if (s.additionalProperties === false) errors.push({ path: `${p}.${key}`, message: 'is not allowed' });
          continue;
        }
        walk(sub, val, `${p}.${key}`);
      }
    } else if (s.type === 'array') {
      if (!Array.isArray(v)) {
        errors.push({ path: p, message: 'expected array' });
        return;
      }
      if (s.minItems !== undefined && v.length < s.minItems) errors.push({ path: p, message: `must have at least ${s.minItems} items` });
      if (s.maxItems !== undefined && v.length > s.maxItems) errors.push({ path: p, message: `must have at most ${s.maxItems} items` });
      v.forEach((item, i) => walk(s.items, item, `${p}[${i}]`));
    } else if (s.type === 'string') {
      if (typeof v !== 'string') {
        errors.push({ path: p, message: 'expected string' });
        return;
      }
      if (s.minLength !== undefined && v.length < s.minLength) errors.push({ path: p, message: `must be at least ${s.minLength} chars` });
      if (s.maxLength !== undefined && v.length > s.maxLength) errors.push({ path: p, message: `must be at most ${s.maxLength} chars` });
    } else if (s.type === 'number' || s.type === 'integer') {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        errors.push({ path: p, message: 'expected number' });
        return;
      }
      if (s.type === 'integer' && !Number.isInteger(v)) errors.push({ path: p, message: 'expected integer' });
      if (s.minimum !== undefined && v < s.minimum) errors.push({ path: p, message: `must be >= ${s.minimum}` });
      if (s.maximum !== undefined && v > s.maximum) errors.push({ path: p, message: `must be <= ${s.maximum}` });
    } else if (s.type === 'boolean') {
      if (typeof v !== 'boolean') errors.push({ path: p, message: 'expected boolean' });
    }
    if (s.enum && !s.enum.includes(v)) errors.push({ path: p, message: `must be one of ${s.enum.join(', ')}` });
  };
  walk(schema, value, path);
  return { ok: errors.length === 0, errors };
}

export function createToolRegistry(tools) {
  const map = new Map();
  const freezeDefinitions = () =>
    Object.freeze(
      JSON.parse(
        canonicalJson(
          [...map.values()]
            .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        ),
      ).map((d) => Object.freeze(d)),
    );
  // K1: freeze deterministic tool schema list for a request series. Tools may be added after
  // construction (MCP servers connect asynchronously before the first step), so rebuild on add.
  let frozenSchemas = freezeDefinitions();
  const add = (tool) => {
    if (!tool || typeof tool.name !== 'string' || !tool.name) throw new Error('tool requires a non-empty name');
    if (map.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`);
    map.set(tool.name, tool);
    frozenSchemas = freezeDefinitions();
  };
  for (const tool of tools) add(tool);

  return {
    addTool(tool) {
      add(tool);
    },
    names() {
      return [...map.keys()].sort();
    },
    tools() {
      return [...map.values()];
    },
    definitions() {
      return frozenSchemas;
    },
    getDef(name) {
      return map.get(name);
    },
    schemaOf(name) {
      return map.get(name)?.parameters;
    },
    validateArgs(name, args) {
      const tool = map.get(name);
      if (!tool) return { ok: false, errors: [{ path: '$', message: `unknown tool ${name}` }], code: TOOL_CODES.NOT_FOUND };
      const res = validateSchema(tool.parameters, args);
      if (!res.ok) return { ...res, code: TOOL_CODES.INVALID_ARGS };
      if (typeof tool.validate === 'function') {
        const extra = tool.validate(args) ?? [];
        if (extra.length > 0) return { ok: false, errors: extra, code: TOOL_CODES.INVALID_ARGS };
      }
      return { ok: true, errors: [], code: undefined };
    },
    renderUi(name, result) {
      const tool = map.get(name);
      try {
        return tool?.renderUi ? tool.renderUi(result) : { summary: `${name}: ok` };
      } catch {
        return { summary: `${name}: rendered` };
      }
    },
    async execute(name, args, ctx) {
      const tool = map.get(name);
      if (!tool) {
        return {
          ok: false,
          isError: true,
          result: { ok: false, error: { code: TOOL_CODES.NOT_FOUND, message: `unknown tool: ${name}` } },
        };
      }
      try {
        const result = await tool.execute(args, ctx);
        // Process / jj tools surface exitCode: treat non-zero, timeout, and abort as failures
        // so callers do not see a misleading ok:true around a failed command.
        const timedOut = result?.timedOut === true;
        const aborted = result?.aborted === true;
        const signaled = result?.signal != null;
        const exitCode = result?.exitCode;
        const hasExit = Object.hasOwn(result ?? {}, 'exitCode');
        const nonzero = hasExit && typeof exitCode === 'number' && exitCode !== 0;
        // A null exit code means the child never exited normally (aborted or killed by a signal).
        // jj_* tools surface only exitCode/timedOut, so this is how an interrupted jj command is
        // detected; do not let it read as ok:true.
        const abnormal = hasExit && exitCode == null && !timedOut && !aborted && !signaled;
        const markedFailed = result?.ok === false;
        if (timedOut || aborted || signaled || nonzero || abnormal || markedFailed) {
          const code = timedOut
            ? 'PROCESS_TIMEOUT'
            : aborted
              ? TOOL_CODES.ABORTED
              : signaled
                ? 'PROCESS_SIGNALED'
                : nonzero
                  ? 'PROCESS_EXIT_NONZERO'
                  : result?.error?.code ?? TOOL_CODES.EXECUTION_FAILED;
          const message = timedOut
            ? 'process timed out'
            : aborted
              ? 'process aborted'
              : signaled
                ? `process terminated by signal ${result.signal}`
                : nonzero
                  ? `process exited with code ${exitCode}`
                  : abnormal
                    ? 'process ended without a normal exit code'
                    : result?.error?.message ?? 'tool reported failure';
          return {
            ok: false,
            isError: true,
            result: {
              ...result,
              ok: false,
              error: result?.error ?? { code, message },
            },
          };
        }
        return { ok: true, isError: false, result };
      } catch (err) {
        if (err instanceof ToolError || typeof err?.code === 'string') {
          return {
            ok: false,
            isError: true,
            result: { ok: false, error: { code: err.code, message: err.message, details: err.details ?? null } },
            toolError: err,
          };
        }
        return {
          ok: false,
          isError: true,
          result: { ok: false, error: { code: TOOL_CODES.EXECUTION_FAILED, message: err?.message ?? String(err) } },
          toolError: err,
        };
      }
    },
  };
}
