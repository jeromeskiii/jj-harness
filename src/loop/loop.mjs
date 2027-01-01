// D3: Minimal Turn/Step loop (~250 lines). No feature flags. Behavior variance goes through hooks.
import { collectStream } from './collect.mjs';

export function createLoop({ session, llm, tools, hooks, config, fs, process: proc }) {
  async function runTurn({ text, attachments, signal }) {
    const priorTurns = session.find('turn/begin');
    const turn = (priorTurns[priorTurns.length - 1]?.data?.turn ?? 0) + 1;
    session.append('turn/begin', { turn });
    session.append('user/input', attachments?.length ? { text, attachments } : { text });

    let step = 0;
    let stopReason = 'completed';
    let fatalError = null;
    let finalText = '';
    let forceCompaction = false;
    let overflowCompacted = false;

    const stopFromHook = async (extra = {}) => {
      const decision = await hooks.beforeStop({ session, turn, step, signal, ...extra });
      session.append('stop/decision', { turn, step, ...decision });
      return decision;
    };

    for (;;) {
      if (signal?.aborted) {
        stopReason = (await stopFromHook()).reason ?? 'aborted';
        break;
      }
      // The cap bounds LLM steps: once maxSteps have run and the model still wants another, stop.
      // A final answer on step maxSteps never reaches here, so it still completes normally.
      if (config.maxSteps && step >= config.maxSteps) {
        stopReason = (await stopFromHook({ stepLimit: true })).reason ?? 'max_steps';
        break;
      }
      step++;
      session.append('step/begin', { turn, step });

      let prepared;
      try {
        prepared = await hooks.beforeStep({ session, turn, step, atTurnBoundary: step === 1, forceCompaction, signal });
      } catch (err) {
        session.append('step/error', { turn, step, message: err?.message ?? String(err), code: err?.code ?? null });
        fatalError = err;
        stopReason = 'before_step_error';
        break;
      }
      forceCompaction = false;
      if (prepared?.stop) {
        stopReason = (await stopFromHook(prepared.stopExtra ?? { budgetExceeded: true })).reason ?? 'max_cost';
        session.append('step/end', { turn, step });
        break;
      }

      let stream;
      try {
        stream = await collectStream(llm, {
          messages: prepared.messages,
          tools: prepared.tools,
          payloadHash: prepared.payloadHash,
          requestHash: prepared.requestHash,
          model: config.model,
          signal,
          cacheBreakpoints: prepared.requestEvent?.data?.cacheBreakpoints,
        });
      } catch (err) {
        session.append('llm/error', {
          turn,
          step,
          code: err?.code ?? 'LLM_UNKNOWN',
          message: err?.message ?? String(err),
          status: err?.status ?? null,
        });
        if (err?.code === 'LLM_CONTEXT_OVERFLOW' && !overflowCompacted) {
          overflowCompacted = true;
          forceCompaction = true;
          session.append('step/end', { turn, step, retryAfterCompaction: true });
          step--;
          continue;
        }
        fatalError = err;
        stopReason = err?.code === 'LLM_ABORTED' ? 'aborted' : 'llm_error';
        break;
      }

      session.append('llm/stream', {
        turn,
        step,
        assistant: {
          text: stream.text,
          toolCalls: stream.toolCalls,
          ...(stream.thinking ? { thinking: stream.thinking } : {}),
          ...(stream.assistantBlocks?.length ? { providerContent: stream.assistantBlocks } : {}),
        },
        usage: stream.usage,
        finishReason: stream.finishReason,
        streamError: stream.error,
        rawStream: stream.deltas,
      });
      if (stream.usage) {
        const u = stream.usage;
        const denom = Math.max(1, u.inputTokens ?? 0);
        session.append('cache/usage', {
          turn,
          step,
          model: config.model,
          inputTokens: u.inputTokens ?? 0,
          outputTokens: u.outputTokens ?? 0,
          cacheReadTokens: u.cacheReadTokens ?? 0,
          cacheWriteTokens: u.cacheWriteTokens ?? 0,
          hitRate: u.cacheReadTokens ? Number((u.cacheReadTokens / denom).toFixed(4)) : 0,
        });
      }
      finalText = stream.text ?? '';

      // A truncated (max_tokens) reply is not a successful completion; never execute its tool calls.
      if (stream.toolCalls.length > 0 && stream.finishReason !== 'length') {
        for (const call of stream.toolCalls) {
          const toolCallId = call.id;
          session.append('tool/call', {
            turn,
            step,
            toolCallId,
            name: call.name,
            argsRaw: call.argsRaw,
          });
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

          let resultObj;
          let ok = false;
          let ui;
          let denied = false;
          if (!toolDef) {
            resultObj = { ok: false, error: { code: 'TOOL_NOT_FOUND', message: `unknown tool: ${call.name}` } };
          } else if (!argsValid) {
            resultObj = {
              ok: false,
              error: { code: 'TOOL_SCHEMA_INVALID', message: `invalid arguments for ${call.name}`, details: validationErrors },
            };
          } else {
            let gate;
            try {
              gate = await hooks.beforeTool({
                session,
                call,
                toolCallId,
                toolDef,
                args,
                signal,
              });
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
              resultObj = { ok: false, error: gate.error ?? { code: 'PERMISSION_DENIED', message: 'denied' } };
              denied = true;
            } else {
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
              resultObj = exec.result;
              ok = exec.ok;
              ui = tools.renderUi(call.name, exec.result);
            }
          }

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
        session.append('step/end', { turn, step });
        if (signal?.aborted) {
          stopReason = (await stopFromHook()).reason ?? 'aborted';
          break;
        }
        continue;
      }

      // No tool calls: stopping is a decision, not a default.
      const decision = await stopFromHook({ lastAssistant: stream, toolCallCount: 0 });
      session.append('step/end', { turn, step });
      if (decision.stop) {
        stopReason = decision.reason ?? 'completed';
        break;
      }
    }

    session.append('turn/end', {
      turn,
      stopped: true,
      reason: stopReason,
      steps: step,
      text: finalText,
      error: fatalError ? { code: fatalError.code ?? 'ERROR', message: fatalError.message } : null,
    });
    // max_steps / max_cost / truncated replies fail; verify rollbacks keep ok=true (CLI maps exit).
    const failedStop = /^(llm_error|before_step_error|max_steps|max_steps_rolled_back|max_cost|max_cost_rolled_back|length)$/;
    return {
      ok: !fatalError && !failedStop.test(stopReason),
      text: finalText,
      stopReason,
      steps: step,
      turn,
      error: fatalError ? { code: fatalError.code ?? 'ERROR', message: fatalError.message } : null,
    };
  }

  return { runTurn };
}
