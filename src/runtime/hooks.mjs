// D3: the four lifecycle hooks. All behavior variance lives here, not in the loop.
import { canonicalJson, sha256Hex } from '../session/canonical.mjs';
import {
  deriveMessages,
  estimateTokens,
  payloadFingerprint,
  requestFingerprint,
  toolsFingerprint,
} from '../session/derive.mjs';
import { SYSTEM_PROMPT, CACHE_BREAKPOINTS, PROMPT_TEMPLATE_VERSION } from './prompts.mjs';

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
}) {
  let pendingDelta = null;
  let mutatedSinceVerify = false;
  let verifyAttempts = 0;
  // Snapshot baseline is scoped per turn; failed attempts are retried on the next mutating tool.
  let baselineOpId = null;
  const lastSeries = session.lastOfType('cache/series');
  let lastPrefixHash = lastSeries?.data?.prefixHash ?? null;
  let seriesId = lastSeries?.seq ?? null;

  function resetTurnSnapshotState() {
    baselineOpId = null;
    mutatedSinceVerify = false;
    verifyAttempts = 0;
  }

  async function captureJjSnapshot({ toolCallId, tool, signal }) {
    let out = null;
    let error = null;
    try {
      out = await proc.exec({
        argv: [config.jjBin, '--no-pager', '--color=never', 'op', 'log', '--no-graph', '-n', '1', '-T', 'id ++ "\\n"'],
        cwd: '.',
        timeoutMs: 10000,
        signal,
      });
    } catch (err) {
      error = { code: err?.code ?? 'JJ_SNAPSHOT_ERROR', message: err?.message ?? String(err) };
    }
    const opId = out && out.exitCode === 0 ? String(out.stdout ?? '').trim().split(/\r?\n/)[0]?.trim() : '';
    if (opId && /^[a-zA-Z0-9]+$/.test(opId)) {
      baselineOpId = opId;
      session.append('jj/snapshot', { opId, toolCallId, tool });
      return opId;
    }
    // Leave baselineOpId unset so a later mutating tool can retry the snapshot.
    session.append('jj/snapshot_skipped', {
      toolCallId,
      tool,
      exitCode: out?.exitCode ?? null,
      stderr: (out?.stderr ?? '').slice(0, 500),
      error,
    });
    return null;
  }

  async function restoreJjSnapshot({ reason }) {
    if (!baselineOpId) return false;
    let out = null;
    let error = null;
    try {
      out = await proc.exec({
        argv: [config.jjBin, '--no-pager', '--color=never', 'op', 'restore', baselineOpId],
        cwd: '.',
        timeoutMs: 15000,
      });
    } catch (err) {
      error = { code: err?.code ?? 'JJ_ROLLBACK_ERROR', message: err?.message ?? String(err) };
    }
    const ok = Boolean(out && out.exitCode === 0 && !out.timedOut && !out.aborted);
    session.append('jj/rollback', {
      opId: baselineOpId,
      reason,
      ok,
      exitCode: out?.exitCode ?? null,
      stdout: (out?.stdout ?? '').slice(0, 1000),
      stderr: (out?.stderr ?? '').slice(0, 1000),
      error,
    });
    if (ok) mutatedSinceVerify = false;
    return ok;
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
      ensureSystemEvent();
      let messages = deriveMessages(session.entries());
      const atBoundary = Boolean(ctx.atTurnBoundary ?? ctx.step === 1);
      // Chat/multi-turn: scope jj snapshots to the current turn so a later failed verify
      // cannot roll back earlier successful turns.
      if (atBoundary) resetTurnSnapshotState();

      if (atBoundary || ctx.forceCompaction) {
        if (compaction.shouldCompact({ messages, force: Boolean(ctx.forceCompaction) })) {
          const res = await compaction.compact({
            messages,
            trigger: ctx.forceCompaction ? 'context_overflow' : 'threshold',
            turn: ctx.turn,
            step: ctx.step,
            atTurnBoundary: atBoundary,
            signal: ctx.signal,
          });
          if (res.compacted) messages = deriveMessages(session.entries());
        }
      }

      if (pendingDelta) {
        session.append('context/delta', { text: pendingDelta, reason: 'continuation' });
        pendingDelta = null;
        messages = deriveMessages(session.entries());
      }

      const toolsHash = toolsFingerprint(tools.definitions());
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
      return {
        messages,
        tools: tools.definitions(),
        payloadHash,
        requestHash,
        toolsHash,
        requestEvent,
      };
    },

    // beforeTool — every side effect passes exactly one gate (permission policy object).
    beforeTool: async (ctx = {}) => {
      const decision = await permissions.evaluate({
        toolDef: ctx.toolDef,
        tool: ctx.call?.name,
        args: ctx.args ?? {},
        toolCallId: ctx.toolCallId ?? ctx.call?.id,
        signal: ctx.signal,
        sandbox: config.sandbox,
      });
      const mutating = Boolean(
        ctx.toolDef?.mutates || ctx.toolDef?.tier === 'write' || ctx.toolDef?.tier === 'process',
      );
      if (
        decision.allowed &&
        mutating &&
        !baselineOpId &&
        (config.jjSnapshot || config.rollbackOnVerifyFail)
      ) {
        await captureJjSnapshot({
          toolCallId: ctx.toolCallId ?? ctx.call?.id,
          tool: ctx.toolDef?.name ?? ctx.call?.name,
          signal: ctx.signal,
        });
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
          const written = fs.write(spillRel, content, { signal: ctx.signal, scope: ['.jjh/spill'] });
          spillInfo = { path: written.path, bytes: written.bytes, sha256: sha256Hex(content) };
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
        const notice = `\n…[TRUNCATED: ${originalBytes} bytes total, showing first ${Buffer.byteLength(prefix)}${spillInfo ? `; full output spilled to ${spillInfo.path} sha256=${spillInfo.sha256}` : ''}]`;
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

      const mutating = Boolean(
        ctx.ok && (ctx.toolDef?.mutates || ctx.toolDef?.tier === 'write' || ctx.toolDef?.tier === 'process'),
      );
      if (mutating) {
        mutatedSinceVerify = true;
        session.append('worktree/mutation', {
          toolCallId: ctx.toolCallId,
          tool: toolName,
          path: ctx.toolDef?.scope ? ctx.toolDef.scope(ctx.args) : null,
          argv: ctx.toolDef?.tier === 'process' && Array.isArray(ctx.args?.argv) ? ctx.args.argv : null,
        });
      }
      const ui = ctx.ui ?? tools.renderUi(toolName, ctx.result);
      return { content: delimited, ui, meta, mutated: mutating };
    },

    // beforeStop — stopping is a decision, not a default (continuation, goal checks, post-edit verify).
    beforeStop: async (ctx = {}) => {
      if (ctx.signal?.aborted) {
        if (config.rollbackOnVerifyFail && baselineOpId && mutatedSinceVerify) {
          const rolledBack = await restoreJjSnapshot({ reason: 'aborted' });
          return { stop: true, reason: rolledBack ? 'aborted_rolled_back' : 'aborted' };
        }
        return { stop: true, reason: 'aborted' };
      }
      if (config.maxSteps && ctx.step >= config.maxSteps) {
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

      if (config.verifyArgv && mutatedSinceVerify) {
        if (verifyAttempts >= (config.maxContinuations ?? 2)) {
          if (config.rollbackOnVerifyFail && baselineOpId) {
            const rolledBack = await restoreJjSnapshot({ reason: 'verify_failed_budget' });
            return { stop: true, reason: rolledBack ? 'verify_failed_rolled_back' : 'verify_failed_budget' };
          }
          return { stop: true, reason: 'verify_failed_budget' };
        }
        verifyAttempts++;
        let out = null;
        let error = null;
        try {
          out = await proc.exec({
            argv: config.verifyArgv,
            cwd: '.',
            timeoutMs: 30000,
            signal: ctx.signal,
          });
        } catch (err) {
          error = { code: err?.code ?? 'VERIFY_ERROR', message: err?.message ?? String(err) };
        }
        const ok = Boolean(out && out.exitCode === 0 && !out.timedOut && !out.aborted);
        session.append('verify/result', {
          argv: config.verifyArgv,
          attempt: verifyAttempts,
          ok,
          exitCode: out?.exitCode ?? null,
          timedOut: out?.timedOut ?? false,
          stdout: (out?.stdout ?? '').slice(0, 1000),
          stderr: (out?.stderr ?? '').slice(0, 1000),
          error,
        });
        if (ok) {
          mutatedSinceVerify = false;
          return { stop: true, reason: 'verified' };
        }
        pendingDelta = `Post-edit verification failed (${error ? error.code : `exit ${out?.exitCode}`}). Fix the issue, then finish.`;
        return { stop: false, reason: 'verify_failed', verifyExitCode: out?.exitCode ?? null };
      }
      return { stop: true, reason: 'completed' };
    },
  };
}
