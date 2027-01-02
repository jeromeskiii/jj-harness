// D3: the four lifecycle hooks. All behavior variance lives here, not in the loop.
import { canonicalJson, sha256Hex } from '../session/canonical.mjs';
import {
  deriveMessages,
  estimateTokens,
  payloadFingerprint,
  requestFingerprint,
  toolsFingerprint,
} from '../session/derive.mjs';
import { pendingCheckpoints } from '../session/jj-checkpoints.mjs';
import { buildMutationEvent } from './mutation-event.mjs';
import { SYSTEM_PROMPT, CACHE_BREAKPOINTS, PROMPT_TEMPLATE_VERSION } from './prompts.mjs';
import { createTask, PermissionError } from './skill-gateway.mjs';
import { formatSpill } from './spill-format.mjs';
import { verifyCommandUnchanged } from './config.mjs';

const VERIFY_CHANGED_MESSAGE =
  'the check command is missing or differs from the approved one, so it did not run and the edits are unverified; restart jjh to review it';

function sanitizeId(id) {
  return String(id).replace(/[^A-Za-z0-9_.-]/g, '_');
}

export function createHooks({
  session,
  fs,
  process: proc,
  tools,
  permissions,
  compaction,
  config,
  redactor,
  llm,
  skillGateway = null,
  mcp = null,
  mcpAllowed = null,
  mcpDisallowed = null,
  userHooks = null,
  costBudget = null,
}) {
  let pendingDelta = null;
  let mcpReady = false;
  let mutatedSinceVerify = false;
  let verifyAttempts = 0;
  let checkFailed = false;
  let onStopAttempts = 0;
  // Snapshot baseline is scoped per turn; failed attempts are retried on the next mutating tool.
  let baselineOpId = null;
  let turnStartSeq = session.lastSeq;
  const lastSeries = session.lastOfType('cache/series');
  let lastPrefixHash = lastSeries?.data?.prefixHash ?? null;
  let seriesId = lastSeries?.seq ?? null;

  function resetTurnSnapshotState() {
    baselineOpId = null;
    turnStartSeq = session.lastSeq;
    mutatedSinceVerify = false;
    verifyAttempts = 0;
    checkFailed = false;
    onStopAttempts = 0;
  }

  async function captureJjSnapshot({ toolCallId, tool, signal }) {
    if (signal?.aborted) return null;
    let out = null;
    let error = null;
    try {
      // Do not forward the run AbortSignal into `jj op log`: jj snapshots the working copy into
      // the colocated Git backend during `op log`, so SIGTERM mid-flight can leave stale
      // `.git/index.lock` or `.git/refs/jj/keep/*.lock` files that break the subsequent rollback.
      out = await proc.exec({
        argv: [config.jjBin, '--no-pager', '--color=never', 'op', 'log', '--no-graph', '-n', '1', '-T', 'id ++ "\\n"'],
        cwd: '.',
        timeoutMs: 10000,
      });
    } catch (err) {
      error = { code: err?.code ?? 'JJ_SNAPSHOT_ERROR', message: err?.message ?? String(err) };
    }
    const opId = out && out.exitCode === 0 ? String(out.stdout ?? '').trim().split(/\r?\n/)[0]?.trim() : '';
    if (opId && /^[a-zA-Z0-9]+$/.test(opId)) {
      // First successful capture of the turn is the whole-turn baseline; every capture is also a
      // per-mutation checkpoint so a bad edit can be undone without losing the rest of the turn.
      const baseline = !baselineOpId;
      if (baseline) {
        baselineOpId = opId;
        session.append('jj/snapshot', { opId, toolCallId, tool });
      }
      session.append('jj/checkpoint', { opId, toolCallId, tool, baseline });
      return opId;
    }
    // Leave state unset so a later mutating tool can retry the capture.
    session.append('jj/snapshot_skipped', {
      toolCallId,
      tool,
      exitCode: out?.exitCode ?? null,
      stderr: (out?.stderr ?? '').slice(0, 500),
      error,
    });
    return null;
  }

  async function restoreJjSnapshot({ reason, opId = baselineOpId, scope = 'turn' }) {
    if (!opId) return false;
    let out = null;
    let error = null;
    try {
      out = await proc.exec({
        argv: [config.jjBin, '--no-pager', '--color=never', 'op', 'restore', opId],
        cwd: '.',
        timeoutMs: 15000,
      });
    } catch (err) {
      error = { code: err?.code ?? 'JJ_ROLLBACK_ERROR', message: err?.message ?? String(err) };
    }
    const ok = Boolean(out && out.exitCode === 0 && !out.timedOut && !out.aborted);
    session.append('jj/rollback', {
      opId,
      reason,
      scope,
      ok,
      exitCode: out?.exitCode ?? null,
      stdout: (out?.stdout ?? '').slice(0, 1000),
      stderr: (out?.stderr ?? '').slice(0, 1000),
      error,
    });
    if (ok) mutatedSinceVerify = false;
    return ok;
  }

  async function runVerify({ signal, attempt, phase }) {
    let out = null;
    let skipped = false;
    let error = null;
    try {
      if (!verifyCommandUnchanged(config)) {
        // After a failed check this stays a failure, so editing the check cannot clear the result.
        skipped = !checkFailed;
        error = { code: 'VERIFY_UNTRUSTED', message: VERIFY_CHANGED_MESSAGE };
      } else {
        out = await proc.exec({ argv: config.verifyArgv, cwd: '.', timeoutMs: 30000, signal });
      }
    } catch (err) {
      error = { code: err?.code ?? 'VERIFY_ERROR', message: err?.message ?? String(err) };
    }
    const ok = Boolean(out && out.exitCode === 0 && !out.timedOut && !out.aborted);
    session.append('verify/result', {
      argv: config.verifyArgv,
      attempt,
      ...(phase ? { phase } : {}),
      ok,
      ...(skipped ? { skipped } : {}),
      exitCode: out?.exitCode ?? null,
      timedOut: out?.timedOut ?? false,
      stdout: (out?.stdout ?? '').slice(0, 1000),
      stderr: (out?.stderr ?? '').slice(0, 1000),
      error,
    });
    return { ok, out, error };
  }

  // Verification exhausted its budget. Whole-turn scope restores the turn baseline. Mutation scope
  // walks back one mutation at a time (newest first), re-verifying after each restore, and stops
  // at the first state that verifies, so only the bad edits are lost. The oldest checkpoint is the
  // turn baseline, which is trusted without re-verifying.
  async function rollbackAfterVerifyFailure({ signal }) {
    if (config.rollbackScope !== 'mutation') return restoreJjSnapshot({ reason: 'verify_failed_budget' });
    const turnCheckpoints = pendingCheckpoints(session.events).filter((cp) => cp.seq > turnStartSeq);
    if (turnCheckpoints.length === 0) return restoreJjSnapshot({ reason: 'verify_failed_budget' });
    for (let i = turnCheckpoints.length - 1; i >= 0; i--) {
      const cp = turnCheckpoints[i];
      const restored = await restoreJjSnapshot({
        reason: 'verify_failed_budget',
        opId: cp.opId,
        scope: 'mutation',
      });
      if (!restored) return false;
      if (i === 0) return true;
      const probe = await runVerify({ signal, attempt: i, phase: 'rollback_probe' });
      if (probe.ok) return true;
    }
    return true;
  }

  // Skill gateway (opt-in): the task is the newest user input plus trusted policy defaults, so
  // exposure and per-call authorization are recomputed from the same inputs on every call.
  function currentGate() {
    if (!skillGateway) return null;
    const objective = session.lastOfType('user/input')?.data?.text ?? '';
    const task = createTask({
      objective,
      risk: skillGateway.risk,
      capabilities: skillGateway.taskDefaults.capabilities,
      metadata: skillGateway.taskDefaults.metadata,
    });
    return { task, activations: skillGateway.gateway.catalog.activate(task) };
  }

  function exposedDefinitions() {
    const gate = currentGate();
    if (!gate) return tools.definitions();
    const allowed = skillGateway.gateway.exposedTools(gate.activations, gate.task);
    return tools.definitions().filter((def) => allowed.has(def.name));
  }

  function ensureSystemEvent() {
    if (session.find('system').length > 0) return;
    const toolsHash = toolsFingerprint(tools.definitions());
    session.append('system', {
      text: SYSTEM_PROMPT,
      templateVersion: PROMPT_TEMPLATE_VERSION,
      toolsHash,
      toolNames: tools.names(),
    });
  }

  return {
    // beforeStep — ONLY place the outgoing payload is modified (assembly, injection, compaction, cache check).
    beforeStep: async (ctx = {}) => {
      if (costBudget?.exceeded()) {
        return { stop: true, stopExtra: { budgetExceeded: true } };
      }
      // Connect configured MCP servers once and expose their tools before the first LLM request.
      if (mcp && !mcpReady) {
        await mcp.ensureConnected();
        const added = await mcp.registerTools(tools, { allowed: mcpAllowed, disallowed: mcpDisallowed });
        mcpReady = true;
        if (session.find('mcp/connected').length === 0) {
          session.append('mcp/connected', { servers: mcp.summary(), tools: added });
        }
      }
      ensureSystemEvent();
      let messages = deriveMessages(session.entries());
      const atBoundary = Boolean(ctx.atTurnBoundary ?? ctx.step === 1);
      // Chat/multi-turn: scope jj snapshots to the current turn so a later failed verify
      // cannot roll back earlier successful turns.
      if (atBoundary) resetTurnSnapshotState();

      if (atBoundary || ctx.forceCompaction) {
        const trigger = ctx.forceCompaction ? 'context_overflow' : 'threshold';
        if (compaction.shouldCompact({ messages, force: Boolean(ctx.forceCompaction) })) {
          // Cheap stage first: clear old tool-result payloads before paying for a model summary.
          const elided = await compaction.microcompact({
            messages,
            trigger,
            turn: ctx.turn,
            step: ctx.step,
            atTurnBoundary: atBoundary,
            signal: ctx.signal,
          });
          if (elided?.compacted) messages = deriveMessages(session.entries());
          // Elision alone may bring a threshold-triggered payload back under the limit. A
          // provider-reported overflow is always followed by a summary to guarantee a shrink.
          if (compaction.shouldCompact({ messages, force: Boolean(ctx.forceCompaction) })) {
            const res = await compaction.compact({
              messages,
              trigger,
              turn: ctx.turn,
              step: ctx.step,
              atTurnBoundary: atBoundary,
              signal: ctx.signal,
            });
            if (res.compacted) messages = deriveMessages(session.entries());
          }
        }
      }

      if (pendingDelta) {
        session.append('context/delta', { text: pendingDelta, reason: 'continuation' });
        pendingDelta = null;
        messages = deriveMessages(session.entries());
      }

      const stepTools = exposedDefinitions();
      const toolsHash = toolsFingerprint(stepTools);
      const systemMsg = messages.find((m) => m.role === 'system');
      const systemText = systemMsg?.content ?? '';
      const prefixHash = sha256Hex(
        canonicalJson({
          system: systemText,
          toolsHash,
          templateVersion: PROMPT_TEMPLATE_VERSION,
        }),
      );
      if (prefixHash !== lastPrefixHash) {
        const seriesEvent = session.append('cache/series', {
          prefixHash,
          systemPrefixHash: sha256Hex(systemText),
          toolsHash,
          templateVersion: PROMPT_TEMPLATE_VERSION,
          cacheBreakpoints: CACHE_BREAKPOINTS,
          frozen: true,
        });
        lastPrefixHash = prefixHash;
        seriesId = seriesEvent.seq;
      }

      const payloadHash = payloadFingerprint(messages);
      const requestHash = requestFingerprint({
        templateVersion: PROMPT_TEMPLATE_VERSION,
        toolsHash,
        payloadHash,
      });
      const requestEvent = session.append('llm/request', {
        payloadHash,
        requestHash,
        toolsHash,
        templateVersion: PROMPT_TEMPLATE_VERSION,
        seriesId,
        messageCount: messages.length,
        estimatedTokens: estimateTokens(messages),
        cacheBreakpoints: CACHE_BREAKPOINTS,
      });
      const resolveModel = () => llm?.currentModel?.() ?? config.model;
      return {
        messages,
        tools: stepTools,
        payloadHash,
        requestHash,
        toolsHash,
        requestEvent,
        model: resolveModel(),
        resolveModel,
      };
    },

    // beforeTool — every side effect passes exactly one gate (permission policy object).
    beforeTool: async (ctx = {}) => {
      const abortedDeny = () => ({
        allowed: false,
        decision: 'deny',
        reason: 'aborted',
        error: { code: 'ABORTED', message: 'tool call aborted' },
      });
      if (ctx.signal?.aborted) return abortedDeny();
      const gate = currentGate();
      if (gate) {
        const name = ctx.toolDef?.name ?? ctx.call?.name;
        try {
          skillGateway.gateway.authorize(
            { name, arguments: ctx.args ?? {}, confirmed: skillGateway.confirmed === true },
            gate.task,
            gate.activations,
          );
        } catch (err) {
          if (!(err instanceof PermissionError)) throw err;
          session.append('permission/decision', {
            tool: name,
            tier: ctx.toolDef?.tier ?? 'process',
            toolCallId: ctx.toolCallId ?? ctx.call?.id,
            decision: 'deny',
            reason: 'skill_gateway',
            message: err.message,
          });
          return {
            allowed: false,
            decision: 'deny',
            reason: 'skill_gateway',
            error: { code: err.code, message: err.message },
          };
        }
      }
      const decision = await permissions.evaluate({
        toolDef: ctx.toolDef,
        tool: ctx.call?.name,
        args: ctx.args ?? {},
        toolCallId: ctx.toolCallId ?? ctx.call?.id,
        signal: ctx.signal,
        sandbox: config.sandbox,
      });
      if (decision.allowed && userHooks?.hasHooks('pre-tool')) {
        const toolName = ctx.toolDef?.name ?? ctx.call?.name;
        const targetPath = ctx.toolDef?.scope?.(ctx.args ?? {}) ?? ctx.args?.path ?? null;
        const hookRes = await userHooks.run('pre-tool', { tool: toolName, path: targetPath }, { signal: ctx.signal });
        if (hookRes.blocked) {
          session.append('permission/decision', {
            tool: toolName,
            tier: ctx.toolDef?.tier ?? 'process',
            toolCallId: ctx.toolCallId ?? ctx.call?.id,
            decision: 'deny',
            reason: 'user_hook',
            hook: hookRes.hook,
          });
          return {
            allowed: false,
            decision: 'deny',
            reason: 'user_hook',
            error: {
              code: 'HOOK_BLOCKED',
              message: hookRes.message || `blocked by pre-tool hook "${hookRes.hook}"`,
            },
          };
        }
      }
      if (decision.allowed && ctx.signal?.aborted) return abortedDeny();
      const mutating = Boolean(
        ctx.toolDef?.mutates || ctx.toolDef?.tier === 'write' || ctx.toolDef?.tier === 'process',
      );
      if (
        decision.allowed &&
        mutating &&
        // jj_undo is itself the recovery path, not a mutation to checkpoint and undo again.
        (ctx.toolDef?.name ?? ctx.call?.name) !== 'jj_undo' &&
        (config.jjSnapshot || config.rollbackOnVerifyFail)
      ) {
        const opId = await captureJjSnapshot({
          toolCallId: ctx.toolCallId ?? ctx.call?.id,
          tool: ctx.toolDef?.name ?? ctx.call?.name,
          signal: ctx.signal,
        });
        if (ctx.signal?.aborted) return abortedDeny();
        // --rollback-on-verify-fail promises to restore the workspace if verification fails or the
        // run aborts. Without a captured checkpoint that promise cannot be kept, so refuse the
        // mutation (fail closed) rather than make an edit that can no longer be rolled back.
        if (opId === null && config.rollbackOnVerifyFail) {
          return {
            allowed: false,
            decision: 'deny',
            reason: 'jj_snapshot_failed',
            error: {
              code: 'JJ_SNAPSHOT_FAILED',
              message:
                'jj snapshot capture failed; refusing mutation because --rollback-on-verify-fail cannot be guaranteed',
            },
          };
        }
      }
      return decision;
    },

    // afterTool — truncation, spill-to-disk, mutation tracking, redaction, delimiting untrusted data.
    afterTool: async (ctx = {}) => {
      const toolName = ctx.toolDef?.name ?? ctx.call?.name;
      let content = redactor.redactString(canonicalJson(ctx.result));
      const originalBytes = Buffer.byteLength(content);
      const limit = config.toolResultMaxBytes ?? 4096;
      // Keep command status machine-readable even when the result body spills.
      // Record command status even when the tool is marked failed (non-zero exit).
      const metaStatus = ctx.result && Object.hasOwn(ctx.result, 'exitCode')
        ? { exitCode: Number.isInteger(ctx.result.exitCode) ? ctx.result.exitCode : null,
            timedOut: ctx.result.timedOut === true, aborted: ctx.result.aborted === true }
        : null;
      let meta = metaStatus ? { command: metaStatus } : {};
      if (originalBytes > limit) {
        const prefix = Buffer.from(content).subarray(0, limit).toString('utf8');
        const spillRel = `.jjh/spill/${sanitizeId(ctx.toolCallId)}.txt`;
        let spillInfo = null;
        try {
          // A quarter of the limit leaves room for a few lines per fs_read page.
          const spillText = formatSpill(content, Math.max(256, Math.floor(limit / 4)));
          const written = fs.write(spillRel, spillText, { signal: ctx.signal, scope: ['.jjh/spill'] });
          // Spill files live inside the workspace; a self-ignoring .jjh/.gitignore keeps the
          // workspace's git/jj status clean. Best effort: a failure here never fails the tool.
          try {
            const ignoreFile = fs.read('.jjh/.gitignore', { signal: ctx.signal });
            const ignoreText = ignoreFile.content ?? '';
            const coversSpill = ignoreText.split(/\r?\n/).some((line) => {
              const entry = line.trim();
              return (
                entry === '*' ||
                entry === 'spill' ||
                entry === 'spill/' ||
                entry === '/spill' ||
                entry === '/spill/' ||
                entry === '.jjh' ||
                entry === '.jjh/'
              );
            });
            if (!coversSpill) {
              const next = ignoreText === '' || ignoreText.endsWith('\n') ? `${ignoreText}spill/\n` : `${ignoreText}\nspill/\n`;
              fs.write('.jjh/.gitignore', next, { signal: ctx.signal, scope: ['.jjh'] });
            }
          } catch {
            try {
              fs.write('.jjh/.gitignore', '*\n', { signal: ctx.signal, scope: ['.jjh'] });
            } catch {
              /* ignore */
            }
          }
          spillInfo = { path: written.path, bytes: written.bytes, sha256: sha256Hex(spillText) };
          session.append('tool/spill', {
            toolCallId: ctx.toolCallId,
            tool: toolName,
            path: spillInfo.path,
            bytes: spillInfo.bytes,
            sha256: spillInfo.sha256,
            originalBytes,
          });
        } catch (err) {
          meta.spillError = err?.message ?? String(err);
        }
        const notice = `\n…[TRUNCATED: ${originalBytes} bytes total, showing first ${Buffer.byteLength(prefix)}${spillInfo ? `; full output spilled to ${spillInfo.path} sha256=${spillInfo.sha256}; page it with fs_read startLine/endLine, a few lines per call` : ''}]`;
        content = prefix + notice;
        meta = {
          ...meta,
          truncated: true,
          originalBytes,
          spilledTo: spillInfo?.path ?? null,
          spillSha256: spillInfo?.sha256 ?? null,
        };
      }
      // Tool results are untrusted: delimit and escape any closing delimiter embedded in content.
      content = content.replace(/<\/tool_result>/g, '<\\/tool_result>');
      const delimited = `<tool_result tool="${toolName}" call="${ctx.toolCallId}" ok="${Boolean(ctx.ok)}">\n${content}\n</tool_result>`;

      if (ctx.ok && toolName === 'jj_undo' && ctx.result?.restoredOpId) {
        session.append('jj/checkpoint_restored', {
          opId: ctx.result.restoredOpId,
          toolCallId: ctx.toolCallId,
          target: ctx.result.target,
        });
      }

      // A command that ran but failed (non-zero exit, timeout, abort) may still have changed the
      // worktree, so it counts as a mutation; otherwise verification and rollback would be skipped.
      // Denied or never-executed calls carry no command status and still do not count.
      const mutatingTool = Boolean(
        ctx.toolDef?.mutates || ctx.toolDef?.tier === 'write' || ctx.toolDef?.tier === 'process',
      );
      const mutating = mutatingTool && (Boolean(ctx.ok) || (!ctx.denied && metaStatus !== null));
      if (mutating) {
        mutatedSinceVerify = true;
        const normalizedPath = ctx.ok && (toolName === 'fs_write' || toolName === 'fs_edit')
          ? ctx.result?.path : null;
        const path = normalizedPath ?? ctx.toolDef?.scope?.(ctx.args) ?? null;
        session.append('worktree/mutation', {
          toolCallId: ctx.toolCallId,
          tool: toolName,
          ...(ctx.ok ? {} : { commandFailed: true }),
          path,
          argv: ctx.toolDef?.tier === 'process' && Array.isArray(ctx.args?.argv) ? ctx.args.argv : null,
        });
        // Draft boundary: harness emits MutationEvent; it never emits DesignReport.
        session.append('mutation', buildMutationEvent({ session, tool: toolName, path }));
      }
      if (!ctx.denied && userHooks?.hasHooks('post-tool')) {
        const hookPath =
          (ctx.ok && (toolName === 'fs_write' || toolName === 'fs_edit') ? ctx.result?.path : null) ??
          ctx.toolDef?.scope?.(ctx.args ?? {}) ??
          ctx.args?.path ??
          null;
        const hookRes = await userHooks.run(
          'post-tool',
          { tool: toolName, path: hookPath, ok: Boolean(ctx.ok) },
          { signal: ctx.signal },
        );
        if (hookRes.feedback.length > 0) {
          const note = hookRes.feedback.join('\n');
          pendingDelta = pendingDelta ? `${pendingDelta}\n${note}` : note;
        }
      }
      const ui = ctx.ui ?? tools.renderUi(toolName, ctx.result);
      return { content: delimited, ui, meta, mutated: mutating };
    },

    // beforeStop — stopping is a decision, not a default (continuation, goal checks, post-edit verify).
    beforeStop: async (ctx = {}) => {
      const stopForBudget = async () => {
        const snap = costBudget?.summary?.() ?? {};
        session.append('budget/exceeded', {
          spentUsd: snap.spentUsd ?? 0,
          maxCostUsd: snap.maxCostUsd ?? config.maxCostUsd ?? null,
          subagentCostUsd: snap.subagentCostUsd ?? 0,
          tokens: snap.tokens ?? null,
        });
        if (config.rollbackOnVerifyFail && baselineOpId && mutatedSinceVerify) {
          const rolledBack = await restoreJjSnapshot({ reason: 'max_cost' });
          return { stop: true, reason: rolledBack ? 'max_cost_rolled_back' : 'max_cost' };
        }
        return { stop: true, reason: 'max_cost' };
      };
      if (ctx.signal?.aborted) {
        if (config.rollbackOnVerifyFail && baselineOpId && mutatedSinceVerify) {
          const rolledBack = await restoreJjSnapshot({ reason: 'aborted' });
          return { stop: true, reason: rolledBack ? 'aborted_rolled_back' : 'aborted' };
        }
        return { stop: true, reason: 'aborted' };
      }
      if (ctx.budgetExceeded) {
        return stopForBudget();
      }
      if (ctx.stepLimit === true) {
        if (config.rollbackOnVerifyFail && baselineOpId && mutatedSinceVerify) {
          const rolledBack = await restoreJjSnapshot({ reason: 'max_steps' });
          return { stop: true, reason: rolledBack ? 'max_steps_rolled_back' : 'max_steps' };
        }
        return { stop: true, reason: 'max_steps' };
      }
      // Truncated model output is not a successful completion.
      if (ctx.lastAssistant?.finishReason === 'length') {
        return { stop: true, reason: 'length' };
      }

      const finalizeStop = async (reason) => {
        if (userHooks?.hasHooks('on-stop')) {
          const hookRes = await userHooks.run('on-stop', { stopReason: reason }, { signal: ctx.signal });
          if (hookRes.blocked && onStopAttempts < (config.maxContinuations ?? 2)) {
            if (costBudget?.exceeded()) return stopForBudget();
            onStopAttempts++;
            pendingDelta = hookRes.feedback.join('\n') || `on-stop hook "${hookRes.hook}" blocked completion. Address the issue and finish.`;
            return { stop: false, reason: 'hook_blocked', hook: hookRes.hook };
          }
        }
        return { stop: true, reason };
      };

      if (config.verifyArgv && mutatedSinceVerify && !checkFailed && !verifyCommandUnchanged(config)) {
        // Not a failed check: retrying or rolling back would punish an edit the user may have asked for.
        await runVerify({ signal: ctx.signal, attempt: verifyAttempts + 1 });
        mutatedSinceVerify = false;
        return finalizeStop('completed');
      }
      if (config.verifyArgv && mutatedSinceVerify) {
        if (verifyAttempts >= (config.maxContinuations ?? 2)) {
          if (config.rollbackOnVerifyFail && baselineOpId) {
            const rolledBack = await rollbackAfterVerifyFailure({ signal: ctx.signal });
            return finalizeStop(rolledBack ? 'verify_failed_rolled_back' : 'verify_failed_budget');
          }
          return finalizeStop('verify_failed_budget');
        }
        verifyAttempts++;
        const { ok, out, error } = await runVerify({ signal: ctx.signal, attempt: verifyAttempts });
        checkFailed = !ok;
        if (ok) {
          mutatedSinceVerify = false;
          return finalizeStop('verified');
        }
        if (costBudget?.exceeded()) return stopForBudget();
        pendingDelta =
          error?.code === 'VERIFY_UNTRUSTED'
            ? 'The check failed earlier and the check command was then changed, so it did not run again. Restore the check command, fix the issue, then finish.'
            : `Post-edit verification failed (${error ? error.code : `exit ${out?.exitCode}`}). Fix the issue, then finish.`;
        return { stop: false, reason: 'verify_failed', verifyExitCode: out?.exitCode ?? null };
      }
      return finalizeStop('completed');
    },
  };
}
