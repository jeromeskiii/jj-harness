// Parallel Jujutsu (jj) subagent runner: spawns isolated workers in ephemeral `jj workspace add`
// checkouts, runs them concurrently with their own session logs and verify/rollback gates, merges
// clean results into the parent working copy, and surfaces any conflicts via structured hunks.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isCommandAllowed } from './process-local.mjs';
import { formatUsd, resolveModelPricing } from './cost.mjs';
import { validateReplay } from '../session/derive.mjs';
import { jjBase, parseConflictHunks, readConflicts } from '../tools/jj.mjs';
import { runsApprovedCheck } from './config.mjs';

const READONLY_TOOLS = [
  'fs_read',
  'fs_glob',
  'fs_grep',
  'jj_status',
  'jj_diff',
  'jj_log',
  'jj_show',
  'jj_conflict_hunks',
  'todo_write',
];

const MAX_TASKS_PER_CALL = 8;
const DEFAULT_CONCURRENCY = 4;
const MAX_WORKER_TEXT_CHARS = 4000;

function sanitizeName(raw, fallback) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return cleaned || fallback;
}

function parseSummaryFiles(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const m = /^[A-Z?]\s+(.+)$/.exec(line);
      return m ? m[1].trim() : line;
    });
}

function latestVerification(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === 'verify/result' && e.data?.phase !== 'rollback_probe') {
      return {
        ok: Boolean(e.data.ok),
        exitCode: e.data.exitCode ?? null,
        timedOut: Boolean(e.data.timedOut),
        ...(e.data.skipped ? { skipped: true, reason: e.data.error?.message } : {}),
      };
    }
  }
  return null;
}

export function normalizeTaskArgs(args = {}) {
  const rawList = Array.isArray(args.tasks) && args.tasks.length > 0 ? args.tasks : args.prompt ? [args] : [];
  if (rawList.length === 0) {
    return { ok: false, code: 'SUBAGENT_INVALID_ARGS', message: 'task requires either `prompt` or a non-empty `tasks` array' };
  }
  if (rawList.length > MAX_TASKS_PER_CALL) {
    return {
      ok: false,
      code: 'SUBAGENT_INVALID_ARGS',
      message: `task supports at most ${MAX_TASKS_PER_CALL} workers per call (got ${rawList.length})`,
    };
  }
  const usedNames = new Set();
  const tasks = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object' || typeof item.prompt !== 'string' || !item.prompt.trim()) {
      return { ok: false, code: 'SUBAGENT_INVALID_ARGS', message: `task[${i}] requires a non-empty string prompt` };
    }
    const mode = item.mode ?? args.mode ?? 'edit';
    if (mode !== 'edit' && mode !== 'readonly') {
      return { ok: false, code: 'SUBAGENT_INVALID_ARGS', message: `task[${i}].mode must be "edit" or "readonly"` };
    }
    let name = sanitizeName(item.name, `worker-${i + 1}`);
    if (usedNames.has(name)) {
      let n = 2;
      while (usedNames.has(`${name}-${n}`)) n++;
      name = `${name}-${n}`;
    }
    usedNames.add(name);
    tasks.push({
      index: i,
      name,
      prompt: item.prompt.trim(),
      mode,
      baseRev: item.baseRev ?? args.baseRev ?? '@',
      verify: item.verify ?? args.verify,
      verifyArgv: item.verifyArgv ?? args.verifyArgv ?? null,
      maxSteps: item.maxSteps ?? args.maxSteps ?? null,
      model: item.model ?? args.model ?? null,
    });
  }
  const concurrency = Math.max(
    1,
    Math.min(MAX_TASKS_PER_CALL, Math.floor(Number(args.maxConcurrency) || DEFAULT_CONCURRENCY)),
  );
  const merge = args.merge !== false;
  return { ok: true, tasks, concurrency, merge };
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

export function createSubagentRunner({
  config,
  session,
  process: proc,
  fs,
  runtimeFactory,
  baseOptions = {},
  allowedTools = null,
  disallowedTools = null,
  costBudget = null,
} = {}) {
  const activeControllers = new Set();

  async function jj(argv, { signal, cwd = '.' } = {}) {
    return proc.exec({ argv: [...jjBase({ config }), ...argv], cwd, signal });
  }

  // exec() reports a failed jj command through exitCode, so a bare await would hide it.
  async function cleanupJj(action, target, argv, failures) {
    let message;
    try {
      const res = await jj(argv);
      if (res.exitCode === 0) return;
      message = res.stderr.trim() || `exit ${res.exitCode}`;
    } catch (err) {
      message = err?.message ?? String(err);
    }
    failures.push({ action, target, message });
  }

  function resolveWorkerVerifyArgv(task) {
    if (task.mode === 'readonly' || task.verify === false) return { ok: true, verifyArgv: null };
    if (task.verifyArgv !== null && task.verifyArgv !== undefined) {
      if (!Array.isArray(task.verifyArgv) || task.verifyArgv.length === 0 || !task.verifyArgv.every((s) => typeof s === 'string' && s.trim())) {
        return { ok: false, code: 'SUBAGENT_INVALID_ARGS', message: `task "${task.name}" verifyArgv must be a non-empty string array` };
      }
      if (!isCommandAllowed(task.verifyArgv[0], config.allowlist, { pathEnv: config.childEnv?.PATH ?? '/usr/bin:/bin' })) {
        return {
          ok: false,
          code: 'PROCESS_NOT_ALLOWED',
          message: `task "${task.name}" verifyArgv binary not in allowlist: ${task.verifyArgv[0]}`,
        };
      }
      return { ok: true, verifyArgv: [...task.verifyArgv] };
    }
    return { ok: true, verifyArgv: Array.isArray(config.verifyArgv) ? [...config.verifyArgv] : null };
  }

  function resolveMockScript(task) {
    if (typeof baseOptions.subagentScript === 'function') {
      return baseOptions.subagentScript(task);
    }
    if (baseOptions.subagentScripts && typeof baseOptions.subagentScripts === 'object') {
      if (Object.hasOwn(baseOptions.subagentScripts, task.name)) return baseOptions.subagentScripts[task.name];
      if (Object.hasOwn(baseOptions.subagentScripts, task.index)) return baseOptions.subagentScripts[task.index];
    }
    return [{ text: `subagent ${task.name} completed` }];
  }

  function makeWorkerApprovalPrompt(task) {
    if (task.mode === 'readonly') return async () => 'deny';
    // Edit workers run inside isolated ephemeral jj workspaces after the parent `task` call
    // has already been approved. Auto-approve workspace-confined writes; only allow process calls
    // when the parent itself runs in bypass / auto-exec mode.
    const parentAllowsExec = Boolean(
      config.permissionMode === 'bypass' || baseOptions.autoExec || baseOptions.yes || baseOptions.gatewayConfirmed,
    );
    return async (req) => {
      if (req.remoteMutating) return 'deny';
      if (req.tier === 'write') return 'allow_tool';
      if (req.tier === 'process' && parentAllowsExec) return 'allow_once';
      return 'deny';
    };
  }

  function workerToolFilters(task) {
    const deny = new Set(disallowedTools ? [...disallowedTools] : []);
    deny.add('task'); // Strict recursion guard: subagents cannot spawn subagents.
    deny.add('jj_git_push'); // Workers operate locally in ephemeral checkouts; never push remotes.
    if (task.mode === 'readonly') {
      const allow = allowedTools
        ? READONLY_TOOLS.filter((name) => allowedTools.has(name) && !deny.has(name))
        : READONLY_TOOLS.filter((name) => !deny.has(name));
      return { allowedTools: allow, disallowedTools: [...deny] };
    }
    return {
      allowedTools: allowedTools ? [...allowedTools].filter((name) => !deny.has(name)) : undefined,
      disallowedTools: [...deny],
    };
  }

  async function run(args = {}, ctx = {}) {
    const parsed = normalizeTaskArgs(args);
    if (!parsed.ok) {
      return { ok: false, error: { code: parsed.code, message: parsed.message } };
    }
    if (!existsSync(join(config.workspaceRoot, '.jj'))) {
      return {
        ok: false,
        error: {
          code: 'SUBAGENT_REQUIRES_JJ',
          message: 'task requires a Jujutsu (.jj) workspace for isolated parallel workers',
        },
      };
    }

    if (costBudget?.exceeded()) {
      const snap = costBudget.summary();
      return {
        ok: false,
        error: {
          code: 'BUDGET_EXCEEDED',
          message: `session spend cap reached (${formatUsd(snap.spentUsd)} / ${formatUsd(snap.maxCostUsd)}); refusing to spawn subagents`,
        },
      };
    }

    // Validate per-task verifyArgv and model pricing before spawning any workspaces.
    const verifyPlans = new Map();
    for (const task of parsed.tasks) {
      const check = resolveWorkerVerifyArgv(task);
      if (!check.ok) return { ok: false, error: { code: check.code, message: check.message } };
      verifyPlans.set(task.name, check.verifyArgv);
      const taskModel = task.model ?? config.model;
      if (costBudget?.maxCostUsd != null && taskModel && !resolveModelPricing(taskModel, config.modelPricing)) {
        return {
          ok: false,
          error: {
            code: 'COST_PRICING_UNKNOWN',
            message: `task "${task.name}" model "${taskModel}" has no known pricing while --max-cost is active`,
          },
        };
      }
    }

    const batchId = randomUUID().slice(0, 8);
    const signal = ctx.signal;

    // Snapshot parent working copy & capture base op ID / default base change ID.
    const opRes = await jj(['op', 'log', '--no-graph', '--limit', '1', '-T', 'id.short()'], { signal });
    const baseOpId = opRes.exitCode === 0 ? opRes.stdout.trim().split(/\s+/)[0] || null : null;

    const resolveRev = async (rev) => {
      const res = await jj(['log', '--no-graph', `-r=${rev}`, '-T', 'change_id ++ "\\n"'], { signal });
      if (res.exitCode !== 0) {
        return { ok: false, message: res.stderr.trim() || `failed to resolve baseRev "${rev}"` };
      }
      const ids = res.stdout.trim().split(/\r?\n/).filter(Boolean);
      if (ids.length !== 1) {
        return { ok: false, message: `baseRev "${rev}" must resolve to 1 revision (matched ${ids.length})` };
      }
      return { ok: true, changeId: ids[0] };
    };

    const resolvedBases = new Map();
    for (const task of parsed.tasks) {
      if (resolvedBases.has(task.baseRev)) continue;
      const r = await resolveRev(task.baseRev);
      if (!r.ok) return { ok: false, error: { code: 'SUBAGENT_BASE_INVALID', message: r.message } };
      resolvedBases.set(task.baseRev, r.changeId);
    }
    const defaultBaseChangeId = resolvedBases.get(parsed.tasks[0].baseRev);

    // Under Seatbelt, place ephemeral subagent checkouts inside the parent's confined HOME/tmp so
    // the parent's sandboxed `jj workspace add` can write there without dirtying the workspace.
    const batchBaseDir =
      config.sandbox === 'seatbelt' && config.childEnv?.HOME
        ? join(config.childEnv.HOME, 'tmp')
        : tmpdir();
    if (batchBaseDir !== tmpdir()) mkdirSync(batchBaseDir, { recursive: true });
    const batchDir = mkdtempSync(join(batchBaseDir, `jjh-sub-${batchId}-`));
    const createdWorkspaces = [];
    const cleanupFailures = [];
    const controller = new AbortController();
    activeControllers.add(controller);
    const onAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted) controller.abort();
    const unsubBudget = costBudget?.onExceeded?.(() => controller.abort());

    try {
      // 1. Create ephemeral jj workspaces sequentially to avoid jj op-store races.
      const workspaceSpecs = [];
      for (let i = 0; i < parsed.tasks.length; i++) {
        const task = parsed.tasks[i];
        const wsName = `jjh-sub-${batchId}-${i + 1}`;
        const wsPath = join(batchDir, wsName);
        const baseChangeId = resolvedBases.get(task.baseRev);
        const addRes = await jj(['workspace', 'add', wsPath, '--name', wsName, '-r', baseChangeId], {
          signal: controller.signal,
        });
        if (addRes.exitCode !== 0) {
          return {
            ok: false,
            // Filled by `finally`, which forgets the workspaces already created.
            cleanupFailures,
            error: {
              code: 'SUBAGENT_WORKSPACE_FAILED',
              message: `jj workspace add failed for "${task.name}": ${addRes.stderr.trim() || `exit ${addRes.exitCode}`}`,
            },
          };
        }
        createdWorkspaces.push({ wsName, wsPath, task, baseChangeId });
        workspaceSpecs.push({ wsName, wsPath, task, baseChangeId });
      }

      // 2. Run all workers in parallel (bounded by `concurrency`).
      const workerResults = await runPool(workspaceSpecs, parsed.concurrency, async (spec) => {
        const { wsName, wsPath, task, baseChangeId } = spec;
        const workerId = `${batchId}:${task.name}`;
        costBudget?.markWorkerLive?.(workerId);
        if (costBudget?.exceeded()) {
          const snap = costBudget.summary();
          return {
            spec,
            workerId,
            name: task.name,
            mode: task.mode,
            ok: false,
            stopReason: 'max_cost',
            steps: 0,
            text: '',
            costUsd: 0,
            usage: null,
            sessionId: null,
            sessionPath: null,
            validationOk: true,
            verification: null,
            error: {
              code: 'BUDGET_EXCEEDED',
              message: `session spend cap reached (${formatUsd(snap.spentUsd)} / ${formatUsd(snap.maxCostUsd)})`,
            },
          };
        }
        session.append('subagent/start', {
          batchId,
          workerId,
          name: task.name,
          mode: task.mode,
          workspaceName: wsName,
          baseChangeId,
        });

        const verifyArgv = verifyPlans.get(task.name);
        const filters = workerToolFilters(task);
        const maxSteps =
          Number.isFinite(Number(task.maxSteps)) && Number(task.maxSteps) > 0
            ? Math.min(Math.floor(Number(task.maxSteps)), config.maxSteps ?? 16)
            : Math.min(config.maxSteps ?? 16, 12);

        let child = null;
        try {
          child = runtimeFactory({
            workspaceRoot: wsPath,
            sessionDir: config.sessionDir,
            provider: config.provider,
            model: task.model ?? config.model,
            apiKey: config.apiKey,
            baseUrl: config.baseUrl,
            headroomUrl: config.headroomUrl,
            fetchImpl: baseOptions.fetchImpl,
            jjBin: config.jjBin,
            sandbox: config.sandbox,
            dockerImage: config.dockerImage,
            dockerBin: config.dockerBin,
            execAllowlist: baseOptions.execAllowlist,
            configPath: 'none',
            mcpServers: {},
            hooksEnabled: false,
            allowSubagents: false,
            allowedTools: filters.allowedTools,
            disallowedTools: filters.disallowedTools,
            maxSteps,
            maxCostUsd: config.maxCostUsd,
            modelPricing: config.modelPricing,
            parentBudget: costBudget,
            workerId,
            verifyArgv,
            // The approved check runs in a worker only while the worker's checkout still matches it.
            verifyApproval: verifyArgv && runsApprovedCheck(verifyArgv, config.verifyApproval) ? config.verifyApproval : undefined,
            autoVerify: false,
            jjSnapshot: task.mode === 'edit',
            rollbackOnVerifyFail: task.mode === 'edit' && Boolean(verifyArgv),
            approvalPrompt: makeWorkerApprovalPrompt(task),
            instructions: config.instructions,
            skills: config.skills,
            ...(config.provider === 'mock' ? { script: resolveMockScript(task) } : {}),
          });

          const turn = await child.run({ text: task.prompt, signal: controller.signal, seal: true });
          const validation = validateReplay(child.session.entries());
          const verification = latestVerification(child.session.entries());
          const verifyFailed = Boolean(verifyArgv && verification && !verification.ok && !verification.skipped);
          const rolledBack = /rolled_back/.test(String(turn.stopReason ?? ''));
          const workerOk = Boolean(turn.ok && validation.ok && !verifyFailed && !rolledBack);
          const rawText = String(turn.text ?? '');
          const text =
            rawText.length > MAX_WORKER_TEXT_CHARS
              ? `${rawText.slice(0, MAX_WORKER_TEXT_CHARS)}\n…[truncated]`
              : rawText;

          const workerCost = child.costSummary?.() ?? null;
          return {
            spec,
            workerId,
            name: task.name,
            mode: task.mode,
            ok: workerOk,
            stopReason: turn.stopReason,
            steps: turn.steps,
            text,
            costUsd: workerCost?.spentUsd ?? 0,
            usage: workerCost?.tokens ?? null,
            sessionId: child.session.header.sessionId,
            sessionPath: child.session.path,
            validationOk: validation.ok,
            verification,
            error: turn.error ?? (verifyFailed ? { code: 'VERIFY_FAILED', message: 'worker verification failed' } : null),
          };
        } catch (err) {
          const workerCost = child?.costSummary?.() ?? null;
          return {
            spec,
            workerId,
            name: task.name,
            mode: task.mode,
            ok: false,
            stopReason: 'worker_error',
            steps: 0,
            text: '',
            costUsd: workerCost?.spentUsd ?? 0,
            usage: workerCost?.tokens ?? null,
            sessionId: child?.session?.header?.sessionId ?? null,
            sessionPath: child?.session?.path ?? null,
            validationOk: false,
            verification: null,
            error: { code: err?.code ?? 'SUBAGENT_ERROR', message: err?.message ?? String(err) },
          };
        } finally {
          await child?.close?.().catch(() => {});
        }
      });

      // 3. Sequentially snapshot each worker workspace, inspect its change, and label mergeable commits.
      const mergeTargets = [];
      const discardTargets = [];
      const summarizedWorkers = [];

      for (const wr of workerResults) {
        const { wsPath, baseChangeId, task } = wr.spec;
        let changeId = null;
        let empty = true;
        let changedFiles = [];

        // Snapshot worker working copy and read its tip changeId + non-empty status.
        const tipRes = await jj(['-R', wsPath, 'log', '--no-graph', '-r', '@', '-T', 'change_id ++ "\\t" ++ empty']);
        if (tipRes.exitCode === 0) {
          const [id, emptyFlag] = tipRes.stdout.trim().split('\t');
          changeId = id || null;
          // Check the entire range baseChangeId..@ in case the worker created multiple commits.
          if (changeId) {
            const rangeRes = await jj(['-R', wsPath, 'log', '--no-graph', '-r', `${baseChangeId}..${changeId} & ~empty()`, '-T', 'change_id ++ "\\n"']);
            const nonEmptyCommits = rangeRes.exitCode === 0 ? rangeRes.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
            empty = nonEmptyCommits.length === 0 && emptyFlag === 'true';
            if (!empty) {
              // Run against the parent repo root (no `-R wsPath`) so paths are repo-relative.
              const diffRes = await jj(['diff', '--summary', '--from', baseChangeId, '--to', changeId]);
              if (diffRes.exitCode === 0) changedFiles = parseSummaryFiles(diffRes.stdout);
            }
          }
        }

        const mergeable = Boolean(wr.ok && task.mode === 'edit' && changeId && !empty);
        if (mergeable) {
          await jj(['describe', '-r', changeId, `--message=subagent: ${task.name}`]);
          mergeTargets.push({ name: task.name, changeId, baseChangeId });
        } else if (changeId && !empty) {
          discardTargets.push({ name: task.name, changeId, baseChangeId });
        }

        const summary = {
          name: wr.name,
          mode: wr.mode,
          ok: wr.ok,
          stopReason: wr.stopReason,
          steps: wr.steps,
          text: wr.text,
          costUsd: wr.costUsd ?? 0,
          changeId,
          empty,
          changedFiles,
          merged: false,
          sessionId: wr.sessionId,
          sessionPath: wr.sessionPath,
          validationOk: wr.validationOk,
          verification: wr.verification,
          error: wr.error,
        };
        summarizedWorkers.push(summary);

        session.append('subagent/end', {
          batchId,
          workerId: wr.workerId,
          name: wr.name,
          mode: wr.mode,
          ok: wr.ok,
          stopReason: wr.stopReason,
          steps: wr.steps,
          costUsd: wr.costUsd ?? 0,
          ...(wr.usage ? { usage: wr.usage } : {}),
          sessionId: wr.sessionId,
          sessionPath: wr.sessionPath,
          changeId,
          empty,
          changedFiles,
          verification: wr.verification,
          error: wr.error,
        });
      }

      // 4. Forget ephemeral workspaces BEFORE abandoning/merging so jj updates the default workspace cleanly.
      for (const ws of createdWorkspaces.splice(0)) {
        await cleanupJj('workspace forget', ws.wsName, ['workspace', 'forget', ws.wsName], cleanupFailures);
      }

      // Abandon non-empty commits left by failed or readonly-aborted workers.
      for (const target of discardTargets) {
        const range = `${target.baseChangeId}..${target.changeId}`;
        await cleanupJj('abandon', range, ['abandon', range], cleanupFailures);
      }

      // 5. Merge clean edit workers into the parent working copy.
      let mergeChangeId = null;
      let conflictState = { hasConflicts: false, conflicts: [], conflictedRevisions: [] };
      let conflictHunks = [];
      const mergedNames = [];

      if (parsed.merge && mergeTargets.length > 0) {
        const message =
          mergeTargets.length === 1
            ? `subagent: ${mergeTargets[0].name}`
            : `merge subagents: ${mergeTargets.map((t) => t.name).join(', ')}`;
        const mergeRes = await jj(['new', ...mergeTargets.map((t) => t.changeId), '-m', message]);
        if (mergeRes.exitCode !== 0) {
          return {
            ok: false,
            batchId,
            baseChangeId: defaultBaseChangeId,
            baseOpId,
            workers: summarizedWorkers,
            ...(cleanupFailures.length > 0 ? { cleanupFailures } : {}),
            error: {
              code: 'SUBAGENT_MERGE_FAILED',
              message: `jj new merge failed: ${mergeRes.stderr.trim() || `exit ${mergeRes.exitCode}`}`,
            },
          };
        }
        const tip = await jj(['log', '--no-graph', '-r', '@', '-T', 'change_id']);
        mergeChangeId = tip.exitCode === 0 ? tip.stdout.trim() || null : null;
        for (const t of mergeTargets) {
          mergedNames.push(t.name);
          const item = summarizedWorkers.find((w) => w.name === t.name);
          if (item) item.merged = true;
        }
        conflictState = await readConflicts({ config, process: proc, signal });
        if (conflictState.hasConflicts && conflictState.conflicts.length > 0 && fs) {
          for (const c of conflictState.conflicts.slice(0, 8)) {
            try {
              const file = fs.read(c.path);
              const hunks = parseConflictHunks(file.content);
              conflictHunks.push({ path: c.path, description: c.description, hunkCount: hunks.length, hunks });
            } catch {
              /* unreadable conflicted path; conflict list still reports it */
            }
          }
        }
        session.append('subagent/merge', {
          batchId,
          merged: mergedNames,
          mergeChangeId,
          hasConflicts: Boolean(conflictState.hasConflicts),
          conflicts: conflictState.conflicts,
        });
      }

      const allOk = summarizedWorkers.every((w) => w.ok);
      const budgetHit = Boolean(costBudget?.exceeded());
      return {
        ok: allOk,
        batchId,
        baseChangeId: defaultBaseChangeId,
        baseOpId,
        mergeChangeId,
        merged: mergedNames,
        hasConflicts: Boolean(conflictState.hasConflicts),
        conflicts: conflictState.conflicts,
        ...(conflictHunks.length > 0 ? { conflictHunks } : {}),
        ...(budgetHit ? { budgetExceeded: true } : {}),
        workers: summarizedWorkers,
        ...(cleanupFailures.length > 0 ? { cleanupFailures } : {}),
        ...(!allOk
          ? {
              error: budgetHit
                ? {
                    code: 'BUDGET_EXCEEDED',
                    message: `session spend cap reached (${formatUsd(costBudget.spentUsd)} / ${formatUsd(costBudget.maxCostUsd)}) while running subagents`,
                  }
                : {
                    code: 'SUBAGENT_PARTIAL_FAILURE',
                    message: `${summarizedWorkers.filter((w) => !w.ok).length} of ${summarizedWorkers.length} subagent(s) failed`,
                  },
            }
          : {}),
      };
    } finally {
      unsubBudget?.();
      signal?.removeEventListener?.('abort', onAbort);
      activeControllers.delete(controller);
      for (const ws of createdWorkspaces.splice(0)) {
        await cleanupJj('workspace forget', ws.wsName, ['workspace', 'forget', ws.wsName], cleanupFailures);
      }
      try {
        rmSync(batchDir, { recursive: true, force: true });
      } catch {
        /* best effort temp cleanup */
      }
    }
  }

  function abortAll() {
    for (const c of activeControllers) c.abort();
  }

  return { run, abortAll };
}
