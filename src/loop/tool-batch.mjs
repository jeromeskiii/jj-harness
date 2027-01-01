// Tool-call batch execution for one assistant step.
// Native adaptation of pi's parallel tool execution (agent-loop.ts) and per-file mutation
// queue (file-mutation-queue.ts): gates run sequentially in assistant source order, allowed
// calls execute concurrently under a bounded pool, and results are recorded in source order.
// Tools that declare `executionMode: 'sequential'` force the whole batch sequential (pi rule);
// tools that declare `concurrencyKey(args)` serialize only against calls sharing that key.

const DEFAULT_CONCURRENCY = 4;

export function resolveConcurrency(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_CONCURRENCY;
  return Math.min(16, Math.floor(n));
}

// FIFO counting semaphore: earlier acquisitions are guaranteed a permit first, so a task that
// waits on a same-key predecessor never starves the predecessor's permit.
function createPool(limit) {
  let active = 0;
  const waiters = [];
  const release = () => {
    active--;
    const next = waiters.shift();
    if (next) next();
  };
  return {
    tryAcquire() {
      if (active >= limit) return null;
      active++;
      return release;
    },
    async acquire() {
      if (active < limit) {
        active++;
        return;
      }
      await new Promise((resolve) => waiters.push(resolve));
      active++;
    },
    release,
  };
}

function keyOf(toolDef, args) {
  if (typeof toolDef?.concurrencyKey !== 'function') return null;
  try {
    const key = toolDef.concurrencyKey(args);
    return key === undefined || key === null ? null : String(key);
  } catch {
    return null;
  }
}

export async function runToolBatch({
  session,
  llm,
  tools,
  hooks,
  config,
  fs,
  process: proc,
  turn,
  step,
  toolCalls,
  signal,
}) {
  const concurrency = resolveConcurrency(config.toolConcurrency);
  const hasSequentialTool = toolCalls.some((call) => {
    const def = tools.getDef(call.name);
    return !def || def.executionMode === 'sequential';
  });
  // Per-mutation jj checkpoints (rollback-on-verify-fail / --jj-snapshot) need each snapshot to
  // observe the previous mutation, so mutating batches run strictly in order when enabled.
  const mutatingTool = (def) => Boolean(def?.mutates || def?.tier === 'write' || def?.tier === 'process');
  const orderedCheckpoints =
    Boolean(config.jjSnapshot || config.rollbackOnVerifyFail) &&
    toolCalls.some((call) => mutatingTool(tools.getDef(call.name)));
  const sequentialBatch = concurrency <= 1 || hasSequentialTool || orderedCheckpoints;

  async function preflight(call) {
    const toolCallId = call.id;
    session.append('tool/call', { turn, step, toolCallId, name: call.name, argsRaw: call.argsRaw });
    const toolDef = tools.getDef(call.name);
    let args = {};
    let argsValid = false;
    let validationErrors = [];

    if (toolDef) {
      let parseError = null;
      try {
        args = call.argsRaw && call.argsRaw.trim() ? JSON.parse(call.argsRaw) : {};
      } catch (err) {
        parseError = err.message;
      }
      if (parseError) {
        validationErrors = [{ path: '$', message: `invalid JSON args: ${parseError}` }];
      } else {
        const check = tools.validateArgs(call.name, args);
        argsValid = check.ok;
        validationErrors = check.errors;
      }

      if (!argsValid) {
        // E1 repair: one repair round-trip, then surface as a typed tool error.
        let repairInfo = { attempt: 1, accepted: false };
        let repairedRaw;
        try {
          repairedRaw = await llm.repairToolArgs({
            toolName: call.name,
            schema: tools.schemaOf(call.name),
            rawArgs: call.argsRaw,
            errors: validationErrors,
            signal,
          });
        } catch (err) {
          repairInfo.error = err?.message ?? String(err);
        }
        if (typeof repairedRaw === 'string') {
          try {
            const candidate = JSON.parse(repairedRaw);
            const recheck = tools.validateArgs(call.name, candidate);
            if (recheck.ok) {
              args = candidate;
              argsValid = true;
              validationErrors = [];
              repairInfo = { attempt: 1, rawArgs: repairedRaw, accepted: true };
            } else {
              repairInfo = { attempt: 1, rawArgs: repairedRaw, accepted: false, errors: recheck.errors };
            }
          } catch (err) {
            repairInfo = {
              attempt: 1,
              rawArgs: repairedRaw,
              accepted: false,
              errors: [{ path: '$', message: `invalid JSON: ${err.message}` }],
            };
          }
        }
        session.append('tool/repair', {
          toolCallId,
          tool: call.name,
          originalErrors: validationErrors,
          ...repairInfo,
        });
      }
    }

    let immediate = null;
    let gate = null;
    if (!toolDef) {
      immediate = {
        resultObj: { ok: false, error: { code: 'TOOL_NOT_FOUND', message: `unknown tool: ${call.name}` } },
        ok: false,
        denied: false,
      };
    } else if (!argsValid) {
      immediate = {
        resultObj: {
          ok: false,
          error: { code: 'TOOL_SCHEMA_INVALID', message: `invalid arguments for ${call.name}`, details: validationErrors },
        },
        ok: false,
        denied: false,
      };
    } else {
      try {
        gate = await hooks.beforeTool({ session, call, toolCallId, toolDef, args, signal });
      } catch (err) {
        gate = {
          allowed: false,
          error: {
            code: 'PERMISSION_CHECK_FAILED',
            message: `permission check threw (deny by default): ${err?.message ?? String(err)}`,
          },
        };
        session.append('permission/error', { tool: call.name, message: err?.message ?? String(err) });
      }
      if (!gate.allowed) {
        immediate = {
          resultObj: { ok: false, error: gate.error ?? { code: 'PERMISSION_DENIED', message: 'denied' } },
          ok: false,
          denied: true,
        };
      }
    }
    return { call, toolCallId, toolDef, args, argsValid, validationErrors, gate, immediate };
  }

  async function executePrepared(prepared) {
    if (prepared.immediate) return { ...prepared.immediate, ui: undefined };
    const { call, toolDef, args, gate, toolCallId } = prepared;
    const exec = await tools.execute(call.name, args, {
      fs,
      process: proc,
      config,
      session,
      signal,
      toolCallId,
      call,
      pathScope: gate.pathScope,
    });
    return { resultObj: exec.result, ok: exec.ok, denied: false, ui: tools.renderUi(call.name, exec.result) };
  }

  async function finalize(prepared, executed) {
    const { call, toolDef, args, toolCallId } = prepared;
    const { resultObj, ok, denied, ui } = executed;
    const after = await hooks.afterTool({
      session,
      call,
      toolCallId,
      toolDef,
      args,
      result: resultObj,
      ok,
      ui,
      denied,
      signal,
    });
    session.append('tool/result', {
      turn,
      step,
      toolCallId,
      name: call.name,
      content: after.content,
      isError: !ok,
      denied,
      aborted: Boolean(resultObj?.aborted),
      meta: after.meta,
      ui: after.ui,
    });
  }

  if (sequentialBatch) {
    for (const call of toolCalls) {
      const prepared = await preflight(call);
      const executed = await executePrepared(prepared);
      await finalize(prepared, executed);
    }
    return;
  }

  // Parallel: preflight each call in source order and launch its execution as soon as it is
  // gated (so an approved edit lands before the next approval prompt), let allowed executions
  // overlap, then record results in source order.
  const pool = createPool(concurrency);
  const prepared = [];
  const keyChains = new Map();
  const launch = (item) => {
    const key = keyOf(item.toolDef, item.args);
    let releasePermit = pool.tryAcquire();
    return (async () => {
      if (!releasePermit) {
        await pool.acquire();
        releasePermit = pool.release;
      }
      try {
        if (key === null) return await executePrepared(item);
        const previous = keyChains.get(key) ?? Promise.resolve();
        let releaseKey;
        const mine = new Promise((resolve) => {
          releaseKey = resolve;
        });
        const chain = previous.then(() => mine);
        keyChains.set(key, chain);
        await previous;
        try {
          return await executePrepared(item);
        } finally {
          releaseKey();
          if (keyChains.get(key) === chain) keyChains.delete(key);
        }
      } finally {
        releasePermit();
      }
    })();
  };
  const executions = [];
  for (const call of toolCalls) {
    const item = await preflight(call);
    prepared.push(item);
    executions.push(item.immediate ? Promise.resolve({ ...item.immediate, ui: undefined }) : launch(item));
  }
  const executed = await Promise.all(executions);

  for (let i = 0; i < prepared.length; i++) await finalize(prepared[i], executed[i]);
}
