#!/usr/bin/env node
// D4: Headless CLI with --json NDJSON streaming and strict exit codes. Thin surface over the event stream.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { createRuntime } from '../runtime/wire.mjs';
import { runTui } from './tui.mjs';
import { goTuiAvailable, goTuiBinaryPath, runGoTui } from './tui-go.mjs';
import { boundEvent } from '../session/log.mjs';
import { validateReplay } from '../session/derive.mjs';
import { applyRetention, resolveRetentionPolicy } from '../session/retention.mjs';
import { loadFixture } from '../llm/fixture.mjs';
import { createToolRegistry } from '../tools/registry.mjs';
import { createBuiltinTools } from '../tools/builtin.mjs';
import { Config, createRedactor } from '../runtime/config.mjs';
import { runDoctor } from '../runtime/doctor.mjs';
import {
  SessionInventoryError,
  inspectSession,
  listSessions,
  pruneSessions,
  resolveSessionPath,
  validateSessions,
} from '../session/inventory.mjs';

export const EXIT = { OK: 0, RUN_ERROR: 1, USAGE: 2, ABORTED: 130 };

const ABORT_STOP_REASONS = new Set(['aborted', 'aborted_rolled_back']);
const FAILED_STOP_REASONS = new Set([
  'verify_failed_budget',
  'verify_failed_rolled_back',
  'max_steps',
  'max_steps_rolled_back',
  'length',
]);

function classifyRunExit(result) {
  if (ABORT_STOP_REASONS.has(result.stopReason)) return EXIT.ABORTED;
  if (!result.ok || FAILED_STOP_REASONS.has(result.stopReason)) return EXIT.RUN_ERROR;
  return EXIT.OK;
}

const BOOLEAN = new Set([
  'json',
  'yes',
  'auto-write',
  'auto-exec',
  'help',
  'version',
  'pinned',
  'skip-repair',
  'no-seal',
  'list-tools',
  'jj-snapshot',
  'rollback-on-verify-fail',
  'online',
  'apply',
  'include-unsealed',
]);
// `--grant` was accepted but never read by the CLI (grants are session events), so it is now unknown.
const MULTI = new Set(['pin', 'require-tool']);
const VALUE = new Set([
  'workspace', 'session', 'resume', 'provider', 'fixture', 'record', 'model', 'api-key', 'base-url',
  'headroom-url',
  'max-attempts', 'base-delay-ms', 'context-window', 'compaction-margin', 'recent-turns',
  'tool-result-max-bytes', 'max-steps', 'max-continuations', 'goal', 'sandbox', 'docker-image',
  'docker-bin', 'jj-bin', 'rollback-scope', 'session-dir', 'script', 'exec-allowlist', 'verify-argv',
  'verifyArgv', 'prompt', 'retention', 'now', 'out', 'older-than', 'tui-engine', 'instructions', 'skills',
  'skill-policy', 'risk',
  'rtk', 'rtk-bin', 'rtk-timeout-ms',
]);
const EMPTY_UNSAFE = ['verify-argv', 'verifyArgv', 'exec-allowlist', 'script'];
const PROVIDERS = new Set(['mock', 'replay', 'openai', 'anthropic', 'venice']);

// A mistyped flag (--workspce, --max-step) would otherwise be dropped silently and the run would
// proceed with defaults, so unknown options are a usage error.
export function assertKnownOptions(opts) {
  for (const name of Object.keys(opts)) {
    if (name === '_' || BOOLEAN.has(name) || MULTI.has(name) || VALUE.has(name)) continue;
    throw new CliError(`unknown option --${name} (see jjh --help)`);
  }
  // parseArgs stores `true` for a value option with no value (`--max-steps --json`, trailing `--api-key`).
  // Left alone it becomes Number(true) === 1, a truthy "key", or a TypeError deep in path handling.
  // --retention keeps its own, more specific message.
  for (const name of VALUE) {
    if (name !== 'retention' && opts[name] === true) throw new CliError(`--${name} requires a value`);
  }
  // Same for repeatable options: a bare `--pin` is stored as [true].
  for (const name of MULTI) {
    if (opts[name]?.includes(true)) throw new CliError(`--${name} requires a value`);
  }
  // An empty value is just as dangerous for options that gate behavior: the consumers test truthiness,
  // so `--verify-argv ""` would silently skip verification and `--exec-allowlist ""` would silently
  // widen to the default allowlist.
  for (const name of EMPTY_UNSAFE) {
    if (opts[name] === '') throw new CliError(`--${name} requires a non-empty value`);
  }
}

// run/chat take no single-dash flags. `-api-key sk-...` or a typographic dash would otherwise be sent to
// the model as prompt text. Only flag-shaped tokens are rejected (dash(es), a letter, then word characters,
// optionally `=value`, no spaces), so prompts like "- list files" or "-5 is negative" still work.
// Arguments after `--` are literal. The message never echoes a value.
const DASH_LIKE = /^[-\u2010-\u2015\u2212]+[A-Za-z][\w-]*(?:=.*)?$/su;
export function assertNoStrayFlags(opts) {
  const literalFrom = opts.literalFrom ?? opts._.length;
  for (const arg of opts._.slice(1, literalFrom)) {
    if (DASH_LIKE.test(arg)) {
      throw new CliError(`unexpected argument ${arg.split('=')[0]} (flags use --name; put -- before prompt text that starts with a dash)`);
    }
  }
}

// run/chat never guess a provider: the mock answers "ok" with exit 0 and no model involved.
function assertProvider(opts) {
  if (opts.provider === undefined) {
    throw new CliError(`missing --provider (${[...PROVIDERS].join('|')}); use --provider mock for an offline stub`);
  }
  if (!PROVIDERS.has(opts.provider)) {
    throw new CliError(`unknown --provider ${opts.provider} (expected ${[...PROVIDERS].join('|')})`);
  }
}

export class CliError extends Error {
  constructor(message, exit = EXIT.USAGE, code = 'CLI_USAGE') {
    super(message);
    this.exit = exit;
    this.code = code;
  }
}

export function parseArgs(argv) {
  const options = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      Object.defineProperty(options, 'literalFrom', { value: options._.length, enumerable: false });
      options._.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      options._.push(arg);
      continue;
    }
    let name = arg.slice(2);
    let value;
    const eq = name.indexOf('=');
    if (eq !== -1) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (BOOLEAN.has(name)) {
      options[name] = value === undefined ? true : value !== 'false';
    } else if (value !== undefined) {
      if (MULTI.has(name)) (options[name] ??= []).push(value);
      else options[name] = value;
    } else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        if (MULTI.has(name)) (options[name] ??= []).push(true);
        else options[name] = true;
      } else {
        i++;
        if (MULTI.has(name)) (options[name] ??= []).push(next);
        else options[name] = next;
      }
    }
  }
  return options;
}

function num(value, fallback) {
  if (value === undefined) return fallback;
  const n = typeof value === 'string' && value.trim() === '' ? NaN : Number(value);
  if (!Number.isFinite(n)) throw new CliError(`expected number, got ${value}`);
  return n;
}

function makeApprovalPrompt({ yes = false, autoWrite = false, autoExec = false, io, rl } = {}) {
  return async (req) => {
    if (req.tier === 'write' && (yes || autoWrite)) return 'allow_tool';
    if ((req.tier === 'process' || req.tier === 'network') && (yes || autoExec)) return 'allow_once';
    // Non-interactive / missing io must fail closed with a clean deny (FIND-1).
    if (rl || io?.stdin?.isTTY) {
      const own = !rl;
      const iface = rl ?? createInterface({ input: io.stdin, output: io.stderr });
      try {
        const target =
          req.tier === 'write'
            ? `write ${req.path} (${req.tool})`
            : `${req.tier} call: ${(req.argv ?? [req.tool]).join(' ')}`;
        const answer = (await iface.question(`Approve ${target}? [y]once [a]lways [p]ath [n]o: `)).trim().toLowerCase();
        if (answer === 'y' || answer === 'yes') return 'allow_once';
        if (answer === 'a' || answer === 'always') return req.tier === 'write' ? 'allow_tool' : 'allow_once';
        if (answer === 'p' || answer === 'path') return 'allow_path';
        return 'deny';
      } finally {
        if (own) iface.close();
      }
    }
    return 'deny';
  };
}

// Error text can carry upstream response bodies or file snippets, so it passes through the same
// redactor as the session log before it reaches stderr, --json output or CI logs.
export function redactText(opts, text) {
  const message = String(text);
  try {
    return Config.load({
      workspaceRoot: typeof opts.workspace === 'string' ? opts.workspace : undefined,
      apiKey: typeof opts['api-key'] === 'string' ? opts['api-key'] : undefined,
    }).redactor.redactString(message);
  } catch {
    return createRedactor().redactString(message);
  }
}

function writeLine(io, text) {
  io.stdout.write(text + '\n');
}

function buildRuntimeOptions(opts, extra = {}) {
  if (opts['rollback-scope'] !== undefined && !['turn', 'mutation'].includes(opts['rollback-scope'])) {
    throw new CliError(`--rollback-scope must be "turn" or "mutation"; got ${opts['rollback-scope']}`);
  }
  const prompt = opts._.slice(1).join(' ') || opts.prompt || extra.prompt;
  const options = {
    workspaceRoot: opts.workspace,
    sessionPath: opts.session,
    resumePath: opts.resume,
    provider: opts.provider ?? extra.provider ?? 'mock',
    fixturePath: opts.fixture,
    recordFixturePath: opts.record,
    model: opts.model,
    apiKey: opts['api-key'],
    baseUrl: opts['base-url'],
    headroomUrl: opts['headroom-url'],
    maxAttempts: num(opts['max-attempts'], undefined),
    baseDelayMs: num(opts['base-delay-ms'], undefined),
    contextWindow: num(opts['context-window'], undefined),
    compactionMargin: num(opts['compaction-margin'], undefined),
    recentTurns: num(opts['recent-turns'], undefined),
    toolResultMaxBytes: num(opts['tool-result-max-bytes'], undefined),
    maxSteps: num(opts['max-steps'], undefined),
    maxContinuations: num(opts['max-continuations'], undefined),
    goal: opts.goal,
    pinned: opts.pinned,
    pinnedFiles: opts.pin ?? [],
    instructions: opts.instructions,
    skills: opts.skills,
    risk: opts.risk,
    gatewayConfirmed: Boolean(opts.yes ?? extra.yes),
    sandbox: opts.sandbox,
    rtk: opts.rtk,
    rtkBin: opts['rtk-bin'],
    rtkTimeoutMs: num(opts['rtk-timeout-ms'], undefined),
    dockerImage: opts['docker-image'],
    dockerBin: opts['docker-bin'],
    jjBin: opts['jj-bin'],
    jjSnapshot: Boolean(opts['jj-snapshot']),
    rollbackOnVerifyFail: Boolean(opts['rollback-on-verify-fail']),
    rollbackScope: opts['rollback-scope'],
    sessionDir: opts['session-dir'],
    promptTemplateVersion: undefined,
    skipRepair: opts['skip-repair'],
    seal: !opts['no-seal'],
    prompt,
    approvalPrompt: makeApprovalPrompt({
      yes: opts.yes ?? extra.yes ?? false,
      autoWrite: opts['auto-write'] ?? false,
      autoExec: opts['auto-exec'] ?? false,
      io: extra.io,
    }),
  };
  if (opts['exec-allowlist']) {
    options.execAllowlist = String(opts['exec-allowlist'])
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (opts['skill-policy'] !== undefined) {
    try {
      options.skillPolicy = JSON.parse(readFileSync(opts['skill-policy'], 'utf8'));
    } catch (err) {
      throw new CliError(`invalid --skill-policy: ${err.message}`, EXIT.USAGE, 'SKILL_POLICY_INVALID');
    }
  }
  if (opts.script) {
    options.script = JSON.parse(readFileSync(opts.script, 'utf8'));
  }
  const rawVerify = opts['verify-argv'] ?? opts.verifyArgv;
  if (rawVerify) {
    let parsed;
    try {
      parsed = JSON.parse(rawVerify);
    } catch {
      parsed = String(rawVerify).trim().split(/\s+/);
    }
    // `null`, `0` or an object would be falsy/ignored downstream and silently disable verification.
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((part) => typeof part === 'string' && part !== '')) {
      throw new CliError('--verify-argv must be a JSON array of non-empty strings or a plain command');
    }
    options.verifyArgv = parsed;
  }
  return { options, prompt };
}

async function runCommand(opts, io, extra = {}) {
  if (opts.resume) assertResumable(opts.resume);
  // Forward CLI io so approval prompts can detect TTY without throwing (FIND-1).
  const { options, prompt } = buildRuntimeOptions(opts, { ...extra, io });
  if (!prompt && options.provider !== 'replay') throw new CliError('missing prompt (usage: jjh run "prompt")');
  const requiredTools = [...new Set(opts['require-tool'] ?? [])];
  const toolNames = createToolRegistry(createBuiltinTools()).names();
  for (const name of requiredTools) {
    if (!toolNames.includes(name)) throw new CliError(`--require-tool expects a known tool; got ${name}`);
  }
  const checks = new Map(requiredTools.map((name) => [name, { name, status: 'missing', exitCode: null }]));
  let verification = null;
  let rollback = null;
  const runtime = createRuntime(options);
  if (options.provider === 'replay' && extra.assertExhausted) runtime.inner.assertExhausted = true;
  const json = Boolean(opts.json);
  runtime.session.subscribe((event) => {
    const d = event.data;
    if (event.type === 'tool/result' && checks.has(d.name)) {
      const command = d.meta?.command;
      const status = d.denied ? 'denied'
        : d.isError || d.aborted || (command && (command.exitCode !== 0 || command.timedOut || command.aborted))
          ? 'failed' : 'passed';
      checks.set(d.name, { name: d.name, status, exitCode: command?.exitCode ?? null });
    } else if (event.type === 'verify/result' && d.phase !== 'rollback_probe') {
      verification = { status: d.ok ? 'passed' : 'failed', exitCode: d.exitCode, attempt: d.attempt };
    } else if (event.type === 'jj/rollback') {
      rollback = { status: d.ok ? 'passed' : 'failed', exitCode: d.exitCode };
    }
    if (json) writeLine(io, JSON.stringify(boundEvent(event, { maxString: 512, maxArray: 16 })));
  });
  if (json) {
    writeLine(io, JSON.stringify({ type: 'session', sessionId: runtime.session.header.sessionId, path: runtime.session.path }));
  }
  const controller = new AbortController();
  const onSigInt = () => controller.abort();
  process.once('SIGINT', onSigInt);
  let result;
  try {
    result = await runtime.run({ text: prompt, signal: controller.signal });
  } catch (err) {
    if (json) {
      writeLine(io, JSON.stringify({ type: 'error', code: err.code ?? 'RUNTIME_ERROR', message: redactText(opts, err.message) }));
    } else {
      io.stderr.write(`error: ${redactText(opts, err.message)}\n`);
    }
    if (opts.record && runtime.fixture) {
      try {
        writeFileSync(opts.record, JSON.stringify(runtime.fixture()));
      } catch {
        /* ignore */
      }
    }
    return { exitCode: err?.exit ?? EXIT.RUN_ERROR, result: null, runtime };
  } finally {
    process.removeListener('SIGINT', onSigInt);
  }
  // Validate every run, not just replay: live sessions get the same final-record guarantee
  // (chat already validates unconditionally).
  const validation = validateReplay(runtime.session.entries());
  const runExit = classifyRunExit(result);
  const requiredChecks = [...checks.values()];
  const unsatisfied = requiredChecks.filter((check) => check.status !== 'passed');
  const exitCode = runExit !== EXIT.OK ? runExit
    : (validation && !validation.ok) || unsatisfied.length ? EXIT.RUN_ERROR : EXIT.OK;
  if (json) {
    writeLine(
      io,
      JSON.stringify({
        type: 'final',
        ok: exitCode === EXIT.OK,
        exitCode,
        sessionId: runtime.session.header.sessionId,
        sessionPath: runtime.session.path,
        text: result.text,
        stopReason: result.stopReason,
        steps: result.steps,
        validationOk: validation.ok,
        requiredChecks,
        verification: verification ?? (options.verifyArgv ? { status: 'not_run', exitCode: null } : null),
        rollback,
      }),
    );
  } else {
    if (result.text) writeLine(io, result.text);
    if (validation && !validation.ok) {
      io.stderr.write(`validation failed: ${validation.errors.map((e) => e.message).join('; ')}\n`);
    }
    for (const check of unsatisfied) io.stderr.write(`required tool ${check.name}: ${check.status}\n`);
    if (result.error) io.stderr.write(`error: ${result.error.code}: ${redactText(opts, result.error.message)}\n`);
  }
  return { exitCode, result, runtime, validation };
}

async function replayCommand(opts, io) {
  if (!opts.fixture) throw new CliError('replay requires --fixture <path>');
  const fixture = loadFixture(opts.fixture);
  const prompt = opts.prompt ?? fixture.header.prompt ?? opts._.slice(1).join(' ');
  const merged = { ...opts, provider: 'replay', prompt, yes: opts.yes ?? true };
  return runCommand(merged, io, {
    provider: 'replay',
    prompt,
    yes: opts.yes ?? true,
    assertExhausted: true,
  });
}

function readSession(path) {
  if (!path) throw new CliError('missing session path');
  const text = readFileSync(path, 'utf8');
  const lines = text.split('\n').filter((l) => l.trim());
  return lines.map((l) => JSON.parse(l));
}

// Resuming appends to the log, so a sealed (finished) session must be refused before anything is written.
function assertResumable(path) {
  const entries = readSession(path);
  if (entries.at(-1)?.type === 'session/seal') {
    throw new CliError(
      'cannot resume a sealed session; start a new one, or create the original with --no-seal',
    );
  }
}

function validateCommand(opts, io) {
  const entries = readSession(opts._[1] ?? opts.session);
  const report = validateReplay(entries);
  if (opts.json) writeLine(io, JSON.stringify(report));
  else writeLine(io, report.ok ? `OK (${report.checks.length} checks)` : `FAILED (${report.errors.length} errors)`);
  if (!report.ok && !opts.json) for (const err of report.errors) io.stderr.write(`- ${err.message}\n`);
  return report.ok ? EXIT.OK : EXIT.RUN_ERROR;
}

// --retention wins over JJH_RETENTION_POLICY so a one-off scrub can use other windows without touching env.
function resolveScrubPolicy(opts) {
  if (opts.retention === undefined) return Config.load({ workspaceRoot: opts.workspace, lenientJjBin: true }).retention;
  if (opts.retention === true) throw new CliError('--retention requires a JSON file path');
  let overrides;
  try {
    overrides = JSON.parse(readFileSync(opts.retention, 'utf8'));
  } catch (err) {
    throw new CliError(`--retention ${opts.retention}: ${err.code === 'ENOENT' ? 'file not found' : 'not valid JSON'}`);
  }
  return resolveRetentionPolicy(overrides);
}

function scrubCommand(opts, io) {
  const entries = readSession(opts._[1] ?? opts.session);
  const now = opts.now ? Date.parse(opts.now) : Date.now();
  if (Number.isNaN(now)) throw new CliError(`invalid --now: ${opts.now}`);
  const policy = resolveScrubPolicy(opts);
  const result = applyRetention(entries, { now, pinnedOverride: opts.pinned ? true : undefined, policy });
  if (opts.out) writeFileSync(opts.out, result.entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const report = { ok: true, summary: result.summary, out: opts.out ?? null };
  if (opts.json) writeLine(io, JSON.stringify(report));
  else {
    writeLine(
      io,
      `scrubbed ${result.summary.scrubbedStreams} raw streams, ${result.summary.scrubbedToolResults} tool results; pinExpired=${result.summary.pinExpired}; policy=${JSON.stringify(result.summary.policy)}`,
    );
  }
  return EXIT.OK;
}

function parseNow(opts) {
  const now = opts.now ? Date.parse(opts.now) : Date.now();
  if (Number.isNaN(now)) throw new CliError(`invalid --now: ${opts.now}`);
  return now;
}

const pad = (text, width) => String(text ?? '').padEnd(width);

function sessionsCommand(opts, io) {
  const action = opts._[1];
  const dir = opts['session-dir'] ?? Config.load({ workspaceRoot: opts.workspace, lenientJjBin: true }).sessionDir;
  const now = parseNow(opts);
  try {
    switch (action) {
      case 'list': {
        const olderThanDays = opts['older-than'] === undefined ? undefined : num(opts['older-than']);
        const rows = listSessions(dir, {
          olderThanDays,
          workspaceRoot: typeof opts.workspace === 'string' ? opts.workspace : undefined,
          now,
        });
        if (opts.json) writeLine(io, JSON.stringify({ dir, sessions: rows }));
        else if (rows.length === 0) writeLine(io, `no sessions in ${dir}`);
        else {
          for (const r of rows) {
            if (r.error) writeLine(io, `${pad(r.file, 44)} ERROR ${r.error}`);
            else writeLine(io, `${pad(r.sessionId, 38)} ${pad(r.createdAt, 25)} ${pad(r.sealed ? 'sealed' : 'open', 7)} ${pad(`${r.events} ev`, 8)} ${r.model}${r.pinned ? ' pinned' : ''}`);
          }
        }
        return EXIT.OK;
      }
      case 'inspect': {
        const info = inspectSession(resolveSessionPath(opts._[2], dir));
        if (opts.json) writeLine(io, JSON.stringify(info));
        else {
          writeLine(io, `${info.sessionId}  ${info.sealed ? 'sealed' : 'open'}  ${info.events} events  ${info.bytes} bytes`);
          writeLine(io, `created ${info.createdAt}  model ${info.model}  workspace ${info.workspaceRoot}`);
          writeLine(io, `events: ${Object.entries(info.eventTypes).map(([t, n]) => `${t}=${n}`).join(' ')}`);
          if (Object.keys(info.tools).length) writeLine(io, `tools: ${Object.entries(info.tools).map(([t, n]) => `${t}=${n}`).join(' ')}`);
          writeLine(io, info.validation.ok ? `validation OK (${info.validation.checks} checks)` : `validation FAILED: ${info.validation.errors.join('; ')}`);
        }
        return resolveOk(info.validation.ok);
      }
      case 'validate': {
        const reports = validateSessions(dir);
        const allOk = reports.every((r) => r.ok);
        if (opts.json) writeLine(io, JSON.stringify({ dir, ok: allOk, sessions: reports }));
        else {
          for (const r of reports) writeLine(io, `${r.ok ? 'OK    ' : 'FAILED'} ${r.file}${r.ok ? '' : `  ${r.errors[0]}`}`);
          writeLine(io, `${reports.length} session(s), ${reports.filter((r) => !r.ok).length} failed`);
        }
        return resolveOk(allOk);
      }
      case 'prune': {
        const policy = resolveScrubPolicy(opts);
        const results = pruneSessions(dir, { policy, now, apply: Boolean(opts.apply), includeUnsealed: Boolean(opts['include-unsealed']) });
        const failed = results.some((r) => r.action === 'error');
        if (opts.json) writeLine(io, JSON.stringify({ dir, applied: Boolean(opts.apply), policy: policy.days, results }));
        else {
          for (const r of results) {
            if (r.action === 'unchanged') continue;
            const detail = r.reason ?? `streams=${r.scrubbedStreams} toolResults=${r.scrubbedToolResults} skeleton=${r.expiredSkeleton}`;
            writeLine(io, `${pad(r.action, 12)} ${r.file}  ${detail}`);
          }
          writeLine(io, opts.apply ? `pruned ${results.filter((r) => r.action === 'scrubbed').length} of ${results.length} session(s)` : `dry run: ${results.filter((r) => r.action === 'would-scrub').length} of ${results.length} session(s) would change; pass --apply to write`);
        }
        return failed ? EXIT.RUN_ERROR : EXIT.OK;
      }
      default:
        throw new CliError('sessions requires an action: list | inspect <id|path> | validate | prune');
    }
  } catch (err) {
    if (err instanceof SessionInventoryError) throw new CliError(err.message);
    throw err;
  }
}

const resolveOk = (okFlag) => (okFlag ? EXIT.OK : EXIT.RUN_ERROR);

async function doctorCommand(opts, io) {
  const config = Config.load({ lenientJjBin: true, workspaceRoot: opts.workspace, provider: opts.provider, apiKey: opts['api-key'], baseUrl: opts['base-url'], headroomUrl: opts['headroom-url'], jjBin: opts['jj-bin'], sandbox: opts.sandbox, dockerBin: opts['docker-bin'], sessionDir: opts['session-dir'] });
  const report = await runDoctor(config, { online: Boolean(opts.online) });
  if (opts.json) writeLine(io, JSON.stringify(report));
  else {
    for (const c of report.checks) writeLine(io, `${pad(c.status.toUpperCase(), 5)} ${pad(c.name, 12)} ${c.detail}`);
    writeLine(io, report.ok ? 'doctor: all required checks passed' : 'doctor: required checks failed');
  }
  return resolveOk(report.ok);
}

function toolsCommand(opts, io) {
  const registry = createToolRegistry(createBuiltinTools());
  const rows = registry.tools().map((t) => ({ name: t.name, tier: t.tier, description: t.description }));
  if (opts.json) writeLine(io, JSON.stringify(rows));
  else for (const r of rows) writeLine(io, `${r.name}\t${r.tier}\t${r.description}`);
  return EXIT.OK;
}

const CHAT_HELP = `chat commands: /help  /session  /exit  /quit`;

function isChatExit(line) {
  const cmd = line.trim().toLowerCase();
  return cmd === '/exit' || cmd === '/quit' || cmd === '/q';
}

async function chatCommand(opts, io) {
  if (opts.resume) assertResumable(opts.resume);
  const rl = createInterface({ input: io.stdin, output: io.stderr });
  let runtime;
  try {
    const { options } = buildRuntimeOptions(
      { ...opts, 'no-seal': true },
      {
        io,
        provider: opts.provider ?? 'mock',
      },
    );
    options.seal = false;
    options.approvalPrompt = makeApprovalPrompt({
      yes: opts.yes ?? false,
      autoWrite: opts['auto-write'] ?? false,
      autoExec: opts['auto-exec'] ?? false,
      io,
      rl,
    });
    runtime = createRuntime(options);
  } catch (err) {
    rl.close();
    throw err;
  }
  const json = Boolean(opts.json);
  if (json) {
    runtime.session.subscribe((event) => {
      writeLine(io, JSON.stringify(boundEvent(event, { maxString: 512, maxArray: 16 })));
    });
    writeLine(
      io,
      JSON.stringify({ type: 'session', sessionId: runtime.session.header.sessionId, path: runtime.session.path }),
    );
  } else if (io.stdin?.isTTY) {
    io.stderr.write(`jjh chat  session ${runtime.session.path}\n${CHAT_HELP}\n`);
  }

  let lastOk = true;
  const prompt = () => {
    if (io.stdin?.isTTY) io.stderr.write('jjh> ');
  };
  try {
    prompt();
    for await (const line of rl) {
      const text = String(line ?? '').trim();
      if (!text) {
        prompt();
        continue;
      }
      if (isChatExit(text)) break;
      if (text === '/help') {
        if (!json) io.stderr.write(`${CHAT_HELP}\n`);
        prompt();
        continue;
      }
      if (text === '/session') {
        if (json) {
          writeLine(io, JSON.stringify({ type: 'session', sessionId: runtime.session.header.sessionId, path: runtime.session.path }));
        } else {
          writeLine(io, runtime.session.path);
        }
        prompt();
        continue;
      }
      try {
        const result = await runtime.run({ text, seal: false });
        const turnOk = classifyRunExit(result) === EXIT.OK;
        lastOk = turnOk;
        if (json) {
          writeLine(
            io,
            JSON.stringify({
              type: 'turn',
              ok: turnOk,
              text: result.text,
              stopReason: result.stopReason,
              steps: result.steps,
              turn: result.turn,
            }),
          );
        } else {
          if (result.text) writeLine(io, result.text);
          if (result.error) io.stderr.write(`error: ${result.error.code}: ${redactText(opts, result.error.message)}\n`);
        }
      } catch (err) {
        lastOk = false;
        if (json) writeLine(io, JSON.stringify({ type: 'error', code: err.code ?? 'RUNTIME_ERROR', message: redactText(opts, err.message) }));
        else io.stderr.write(`error: ${redactText(opts, err.message)}\n`);
      }
      prompt();
    }
  } finally {
    rl.close();
    runtime.session.seal();
  }

  const validation = validateReplay(runtime.session.entries());
  if (json) {
    writeLine(
      io,
      JSON.stringify({
        type: 'final',
        ok: lastOk && validation.ok,
        sessionId: runtime.session.header.sessionId,
        sessionPath: runtime.session.path,
        validationOk: validation.ok,
      }),
    );
  } else if (!validation.ok) {
    io.stderr.write(`validation failed: ${validation.errors.map((e) => e.message).join('; ')}\n`);
  }
  return lastOk && validation.ok ? EXIT.OK : EXIT.RUN_ERROR;
}

async function tuiCommand(opts, io) {
  if (!io.stdin?.isTTY || !io.stdout?.isTTY) {
    throw new CliError('tui needs an interactive terminal (stdin and stdout TTYs); use jjh chat for pipes');
  }
  if (opts.resume) assertResumable(opts.resume);
  const engine = opts['tui-engine'] ?? 'auto';
  if (!['auto', 'go', 'js'].includes(engine)) {
    throw new CliError(`unknown --tui-engine ${engine} (expected auto|go|js)`);
  }
  const { options } = buildRuntimeOptions({ ...opts, 'no-seal': true }, { io, provider: opts.provider ?? 'mock' });
  options.seal = false;
  const isRealTerminal = io.stdin === process.stdin && io.stdout === process.stdout;
  const useGo = engine === 'go' || (engine === 'auto' && isRealTerminal && goTuiAvailable());
  if (useGo) {
    if (!goTuiAvailable()) {
      throw new CliError(`Go TUI binary not built (${goTuiBinaryPath()}); run npm run tui:build`);
    }
    try {
      return await runGoTui({ options, opts, io });
    } catch (err) {
      if (engine === 'go') throw err;
    }
  }
  return await runTui({ options, opts, io });
}

async function smokeCommand(opts, io) {
  const cfg = Config.load({ workspaceRoot: opts.workspace });
  if (!cfg.apiKey) {
    io.stderr.write('live smoke requires JJH_API_KEY or OPENAI_API_KEY\n');
    return EXIT.USAGE;
  }
  const nonce = `SMOKE-${randomUUID().slice(0, 8)}`;
  const prompt = `Return exactly this token and nothing else: ${nonce}`;
  const merged = { ...opts, _: ['smoke', prompt], provider: 'openai', prompt, json: true, yes: true };
  const before = [];
  const captureIo = {
    ...io,
    stdout: { write: (line) => before.push(line) },
  };
  const { exitCode } = await runCommand(merged, captureIo, { provider: 'openai', prompt });
  const final = before.map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.type === 'final');
  const expected = final?.text?.trim() === nonce;
  if (opts.json) writeLine(io, JSON.stringify({ type: 'smoke', ok: exitCode === EXIT.OK && expected, nonce, got: final?.text }));
  else writeLine(io, exitCode === EXIT.OK && expected ? `smoke OK (${nonce})` : `smoke FAILED (got ${JSON.stringify(final?.text)})`);
  return exitCode === EXIT.OK && expected ? EXIT.OK : EXIT.RUN_ERROR;
}

const HELP = `jjh — confined coding-agent harness (TheHarnesGuide.md)

Usage:
  jjh run "<prompt>" [options]            Run one turn with a provider
  jjh chat [options]                      Interactive multi-turn REPL (same options as run)
  jjh tui [options]                       Full-screen terminal UI (same options as chat)
  jjh replay --fixture <file> [options]   Deterministic offline replay + validator
  jjh validate <session.jsonl> [--json]   Replay-validate a session log
  jjh scrub <session.jsonl> [--out f] [--now ISO] [--retention policy.json] [--json]
  jjh sessions list [--older-than <days>] [--workspace <dir>] [--session-dir <dir>] [--json]
  jjh sessions inspect <id|path> [--json] Header, event counts, tool usage, validation
  jjh sessions validate [--json]          Replay-validate every session in the session dir
  jjh sessions prune [--apply] [--include-unsealed] [--retention f] [--now ISO] [--json]
                                          Apply retention windows to old sessions (dry run unless --apply)
  jjh doctor [--provider p] [--online] [--json]
                                          Check Node, jj, workspace, Docker, session dir and API key
  jjh tools [--json]                      List tools and permission tiers
  jjh smoke [--json]                      Live provider smoke test (requires API key)

Run options:
  --workspace <dir>        Confined workspace root (default cwd)
  --provider mock|replay|openai|anthropic|venice   (required for run/chat; openai/anthropic/venice also need an API key)
  --headroom-url <url>     Optional Headroom proxy URL (or JJH_HEADROOM_URL); routes LLM baseUrl through the proxy
  --fixture <file>         Fixture for replay
  --script <json>          Scripted mock responses
  --session <file>         Session log path (.jsonl)
  --resume <file>          Resume an existing session (crash-safe pairing)
  --record <file>          Record LLM exchanges into a replay fixture
  --yes                    Auto-approve writes (session) and allowed process calls (per call)
  --auto-write             Auto-approve workspace writes only
  --auto-exec              Auto-approve allowlisted process calls only
  --sandbox local|docker   Process seam backend (default local)
  --exec-allowlist a,b,c   Extra allowed commands (added to jj, git, node, rg, ls, cat)
  --pin <path>             Pin a file into context (repeatable)
  --instructions <file|none>  Repo instruction file to inject (default AGENTS.md)
  --skills <glob|none>     Project skill files to inject (default .agents/skills/*/SKILL.md)
  --skill-policy <json>    Skill gateway policy: skill-gated tool exposure + per-call authorization (needs --risk)
  --risk <level>           Task risk for the gateway: low|medium|high|critical (no default)
  --pinned                 Exempt this session's bodies from retention (pin cap, 90d hosted)
  --retention <file>       Retention windows JSON for scrub (overrides JJH_RETENTION_POLICY)
  --context-window <n>     Model effective context window (tokens)
  --compaction-margin <n>  Compaction margin (tokens)
  --recent-turns <n>       Recent turns kept verbatim by compaction
  --tool-result-max-bytes <n>
  --max-steps <n>          Step cap per turn
  --verify-argv <json>     Post-edit verification argv array
  --require-tool <name>    Require latest result from this run to succeed (run/replay, repeatable)
  --jj-bin <path>          Path to jj binary (default JJH_JJ_BIN or jj on PATH)
  --rtk auto|on|off        Route local process commands through RTK (default auto)
  --rtk-bin <path>         RTK binary name or path (default rtk; or JJH_RTK_BIN)
  --rtk-timeout-ms <n>     Timeout for one rtk rewrite probe (default 2000)
  --jj-snapshot            Capture pre-mutation jj operation ID into the session log
  --rollback-on-verify-fail Restore pre-mutation jj op if verification fails or run aborts
  --rollback-scope <s>     turn (default): restore the turn baseline; mutation: undo newest edits one by one until verify passes
  --goal <text>            Goal metadata
  --tui-engine auto|go|js  Full-screen UI engine (auto uses the Go Bubble Tea binary when built)
  --json                   Stream bounded NDJSON events + final record

Exit codes: 0 ok, 1 run error, 2 usage/misconfiguration (missing --provider or API key, unknown option,
option without a value, empty --verify-argv/--exec-allowlist/--script), 130 aborted.
Options take a value as "--name value" or "--name=value". Put "--" before a one-word prompt shaped like a flag.
`;

export async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr, stdin: process.stdin }) {
  const opts = parseArgs(argv);
  const command = opts._[0] ?? (opts.version ? 'version' : opts.help ? 'help' : undefined);
  try {
    assertKnownOptions(opts);
    if (opts.help === true && command !== 'help') {
      writeLine(io, HELP);
      return EXIT.OK;
    }
    if (command === 'run' || command === 'chat' || command === 'tui') {
      assertProvider(opts);
      assertNoStrayFlags(opts);
    }
    if (opts['require-tool'] && command !== 'run' && command !== 'replay') {
      throw new CliError('--require-tool is supported by run and replay only');
    }
    switch (command) {
      case 'version':
        writeLine(io, `jjh ${JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version}`);
        return EXIT.OK;
      case 'help':
      case undefined:
        writeLine(io, HELP);
        return EXIT.OK;
      case 'run': {
        const res = await runCommand(opts, io, { provider: opts.provider ?? 'mock' });
        return res.exitCode;
      }
      case 'chat':
        return await chatCommand(opts, io);
      case 'tui':
        return await tuiCommand(opts, io);
      case 'replay':
        return (await replayCommand(opts, io)).exitCode;
      case 'validate':
        return validateCommand(opts, io);
      case 'scrub':
        return scrubCommand(opts, io);
      case 'tools':
        return toolsCommand(opts, io);
      case 'sessions':
        return sessionsCommand(opts, io);
      case 'doctor':
        return await doctorCommand(opts, io);
      case 'smoke':
        return await smokeCommand(opts, io);
      default:
        throw new CliError(`unknown command: ${command}`);
    }
  } catch (err) {
    // Gateway misconfiguration is a usage error (exit 2), not a run error.
    const USAGE_CODES = new Set([
      'API_KEY_REQUIRED',
      'MODEL_REQUIRED',
      'JJ_BIN_NOT_FOUND',
      'RISK_REQUIRED',
      'RISK_INVALID',
      'SKILL_POLICY_INVALID',
      'SKILL_POLICY_INCOMPLETE',
    ]);
    const exit =
      err instanceof CliError || USAGE_CODES.has(err?.code)
        ? (err.exit ?? EXIT.USAGE)
        : EXIT.RUN_ERROR;
    if (opts.json) {
      writeLine(io, JSON.stringify({ type: 'error', code: err?.code ?? 'ERROR', message: redactText(opts, err?.message ?? err) }));
    } else {
      io.stderr.write(`error: ${redactText(opts, err?.message ?? err)}\n`);
    }
    return exit;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().then((code) => {
    process.exitCode = code;
  });
}
