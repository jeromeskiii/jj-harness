#!/usr/bin/env node
// D4: Headless CLI with --json NDJSON streaming and strict exit codes. Thin surface over the event stream.
import { fstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  Config,
  ConfigError,
  OUTPUT_FORMATS,
  PERMISSION_MODES,
  USER_CONFIG_KEYS,
  createRedactor,
  loadUserConfig,
  readUiEnv,
  resolveConfigPath,
  resolveDefaultProvider,
  saveUserConfig,
} from '../runtime/config.mjs';
import { approvalPreview } from './approval-preview.mjs';
import { toolFilterMatches } from '../runtime/mcp-client.mjs';
import {
  AttachmentError,
  formatAttachmentLabel,
  loadImageAttachments,
  tryLoadLoneImagePath,
} from '../runtime/attachments.mjs';
import {
  MemoryError,
  appendMemoryFact,
  listMemorySources,
  pruneMemoryFile,
  resolveWritableMemoryTarget,
} from '../runtime/memory.mjs';
import { formatUsd } from '../runtime/cost.mjs';

export const EXIT = { OK: 0, RUN_ERROR: 1, USAGE: 2, ABORTED: 130 };

const ABORT_STOP_REASONS = new Set(['aborted', 'aborted_rolled_back']);
const FAILED_STOP_REASONS = new Set([
  'verify_failed_budget',
  'verify_failed_rolled_back',
  'max_steps',
  'max_steps_rolled_back',
  'max_cost',
  'max_cost_rolled_back',
  'length',
]);

function classifyRunExit(result) {
  if (ABORT_STOP_REASONS.has(result.stopReason)) return EXIT.ABORTED;
  if (!result.ok || FAILED_STOP_REASONS.has(result.stopReason)) return EXIT.RUN_ERROR;
  return EXIT.OK;
}

const TURN_COMMANDS = ['run', 'chat', 'tui', 'replay'];
const SESSION_TURN_COMMANDS = ['run', 'chat', 'tui'];
const PROVIDER_COMMANDS = ['run', 'chat', 'tui', 'doctor', 'smoke'];

// One catalog feeds the parser, --help, per-command -h, scoped validation, and shell completions.
const CLI_OPTIONS = [
  // Core options (shown in default `jjh -h`)
  { name: 'help', alias: 'h', kind: 'boolean', group: 'core', commands: 'all', help: 'Show help (add --all for advanced options, or jjh <cmd> -h)' },
  { name: 'all', kind: 'boolean', group: 'core', commands: ['help'], help: 'With -h/--help, show all options including advanced flags' },
  { name: 'version', alias: 'v', kind: 'boolean', group: 'core', commands: ['version'], help: 'Show version' },
  { name: 'print', alias: 'p', kind: 'boolean', group: 'core', commands: ['run'], help: 'Print response and exit (headless one-shot; reads piped stdin)' },
  { name: 'continue', alias: 'c', kind: 'boolean', group: 'core', commands: SESSION_TURN_COMMANDS, help: 'Continue the most recent session for this workspace' },
  { name: 'resume', alias: 'r', kind: 'value', arg: '[id|file]', group: 'core', commands: SESSION_TURN_COMMANDS, help: 'Resume a session by id, prefix, or path (omit in a TTY for an interactive picker)' },
  { name: 'fork-session', kind: 'boolean', group: 'core', commands: SESSION_TURN_COMMANDS, help: 'Continue from --resume/--continue in a new linked session log' },
  { name: 'provider', kind: 'value', arg: 'mock|replay|openai|anthropic|venice', values: ['mock', 'replay', 'openai', 'anthropic', 'venice'], group: 'core', commands: PROVIDER_COMMANDS, help: 'Required for run/chat/tui (or set JJH_PROVIDER / jjh config set provider)' },
  { name: 'model', kind: 'value', arg: '<id>', group: 'core', commands: PROVIDER_COMMANDS, help: 'Model id (or JJH_MODEL). Anthropic has no default' },
  { name: 'fallback-model', kind: 'multi', arg: '<id>', group: 'advanced', commands: PROVIDER_COMMANDS, help: 'Fallback model tried when the primary model fails (repeatable/comma-separated; or JJH_FALLBACK_MODELS)' },
  { name: 'workspace', kind: 'value', arg: '<dir>', group: 'core', commands: [...TURN_COMMANDS, 'scrub', 'sessions', 'doctor', 'smoke', 'memory'], help: 'Confined workspace root (default cwd)' },
  { name: 'output-format', kind: 'value', arg: 'text|json|stream-json', values: ['text', 'json', 'stream-json'], group: 'core', commands: ['run', 'replay', 'config'], help: 'Output format for run/-p (default text; --json aliases stream-json)' },
  { name: 'permission-mode', kind: 'value', arg: 'default|acceptEdits|plan|bypass', values: ['default', 'acceptEdits', 'plan', 'bypass'], group: 'core', commands: TURN_COMMANDS, help: 'Permission mode: default, acceptEdits, plan (read-only), or bypass' },
  { name: 'allowed-tools', kind: 'multi', arg: '<a,b,...>', group: 'core', commands: TURN_COMMANDS, help: 'Restrict active tools to this allowlist (comma-separated or repeatable)' },
  { name: 'disallowed-tools', kind: 'multi', arg: '<a,b,...>', group: 'core', commands: TURN_COMMANDS, help: 'Exclude these tools from the model and runtime (comma-separated or repeatable)' },
  { name: 'yes', kind: 'boolean', group: 'core', commands: [...TURN_COMMANDS, 'smoke'], help: 'Auto-approve writes (session) and allowed process calls (per call)' },
  { name: 'json', kind: 'boolean', group: 'core', commands: ['run', 'chat', 'replay', 'validate', 'scrub', 'sessions', 'doctor', 'tools', 'smoke', 'config', 'memory', 'theme'], help: 'Stream bounded NDJSON events + final record (or JSON report)' },
  { name: 'config', kind: 'value', arg: '<file|none>', group: 'core', commands: [...TURN_COMMANDS, 'sessions', 'doctor', 'smoke', 'config', 'memory', 'theme', 'demo'], help: 'User config JSON path (default ~/.jjh/config.json; none disables; theme.toml lives beside it)' },

  { name: 'theme', kind: 'value', arg: 'nexora|phoenix|auto|<name>', group: 'core', commands: ['theme', 'demo', 'tui'], help: 'Theme for theme/demo/tui output (beats CLI_THEME and theme.toml)' },
  { name: 'width', kind: 'value', arg: '<30-100>', group: 'advanced', commands: ['theme', 'demo'], help: 'Render width in columns (default: terminal width, max 100)' },

  // Advanced options (shown in `jjh -h --all` and matching `jjh <cmd> -h`)
  { name: 'base-url', kind: 'value', arg: '<url>', group: 'advanced', commands: PROVIDER_COMMANDS, help: 'LLM endpoint override (or JJH_BASE_URL)' },
  { name: 'api-key', kind: 'value', arg: '<key>', group: 'advanced', commands: PROVIDER_COMMANDS, help: 'API key (overrides provider env var and JJH_API_KEY; prefer env vars)' },
  { name: 'headroom-url', kind: 'value', arg: '<url>', group: 'advanced', commands: PROVIDER_COMMANDS, help: 'Optional Headroom proxy URL (or JJH_HEADROOM_URL); routes LLM baseUrl through the proxy' },
  { name: 'fixture', kind: 'value', arg: '<file>', group: 'advanced', commands: ['run', 'replay'], help: 'Fixture for replay' },
  { name: 'script', kind: 'value', arg: '<json>', group: 'advanced', commands: SESSION_TURN_COMMANDS, help: 'Scripted mock responses' },
  { name: 'session', kind: 'value', arg: '<file>', group: 'advanced', commands: [...TURN_COMMANDS, 'validate', 'scrub'], help: 'Session log path (.jsonl)' },
  { name: 'record', kind: 'value', arg: '<file>', group: 'advanced', commands: SESSION_TURN_COMMANDS, help: 'Record LLM exchanges into a replay fixture' },
  { name: 'prompt', kind: 'value', arg: '<text>', group: 'advanced', commands: ['run', 'tui', 'replay'], help: 'Prompt text when it is not passed as a positional argument' },
  { name: 'image', kind: 'multi', arg: '<file>', group: 'core', commands: SESSION_TURN_COMMANDS, help: 'Attach an image to the first turn (png/jpeg/webp/gif, repeatable)' },
  { name: 'auto-write', kind: 'boolean', group: 'advanced', commands: TURN_COMMANDS, help: 'Auto-approve workspace writes only' },
  { name: 'auto-exec', kind: 'boolean', group: 'advanced', commands: TURN_COMMANDS, help: 'Auto-approve allowlisted process calls only' },
  { name: 'sandbox', kind: 'value', arg: 'local|seatbelt|docker', values: ['local', 'seatbelt', 'docker'], group: 'advanced', commands: [...TURN_COMMANDS, 'doctor'], help: 'Process seam backend (default local; seatbelt uses macOS sandbox-exec)' },
  { name: 'docker-image', kind: 'value', arg: '<img>', group: 'advanced', commands: TURN_COMMANDS, help: 'Docker image for --sandbox docker' },
  { name: 'docker-bin', kind: 'value', arg: '<path>', group: 'advanced', commands: [...TURN_COMMANDS, 'doctor'], help: 'Docker binary (default docker)' },
  { name: 'exec-allowlist', kind: 'value', arg: 'a,b,c', group: 'advanced', commands: TURN_COMMANDS, help: 'Extra allowed commands (added to jj, git, node, rg, ls, cat, blood, blood-dev)' },
  { name: 'pin', kind: 'multi', arg: '<path>', group: 'advanced', commands: TURN_COMMANDS, help: 'Pin a file into context (repeatable)' },
  { name: 'instructions', kind: 'value', arg: '<file|none>', group: 'advanced', commands: TURN_COMMANDS, help: 'Repo instruction file to inject (default AGENTS.md)' },
  { name: 'skills', kind: 'value', arg: '<glob|none>', group: 'advanced', commands: TURN_COMMANDS, help: 'Project skill files to inject (default .agents/skills/*/SKILL.md)' },
  { name: 'memory', kind: 'value', arg: '<file|none>', group: 'advanced', commands: [...TURN_COMMANDS, 'doctor', 'memory'], help: 'Markdown memory file to inject (default ~/.jjh/memory.md + .jjh/memory.md; none disables)' },
  { name: 'skill-policy', kind: 'value', arg: '<json>', group: 'advanced', commands: TURN_COMMANDS, help: 'Skill gateway policy: skill-gated tool exposure + per-call authorization (needs --risk)' },
  { name: 'risk', kind: 'value', arg: '<level>', values: ['low', 'medium', 'high', 'critical'], group: 'advanced', commands: TURN_COMMANDS, help: 'Task risk for the gateway: low|medium|high|critical (no default)' },
  { name: 'pinned', kind: 'boolean', group: 'advanced', commands: [...TURN_COMMANDS, 'scrub'], help: "Exempt this session's bodies from retention (pin cap, 90d hosted)" },
  { name: 'retention', kind: 'value', arg: '<file>', group: 'advanced', commands: ['scrub', 'sessions'], help: 'Retention windows JSON for scrub/sessions prune (overrides JJH_RETENTION_POLICY)' },
  { name: 'context-window', kind: 'value', arg: '<n>', group: 'advanced', commands: TURN_COMMANDS, help: 'Model effective context window (tokens)' },
  { name: 'compaction-margin', kind: 'value', arg: '<n>', group: 'advanced', commands: TURN_COMMANDS, help: 'Compaction margin (tokens)' },
  { name: 'recent-turns', kind: 'value', arg: '<n>', group: 'advanced', commands: TURN_COMMANDS, help: 'Recent turns kept verbatim by compaction' },
  { name: 'tool-result-max-bytes', kind: 'value', arg: '<n>', group: 'advanced', commands: TURN_COMMANDS, help: 'Cap on one tool result before spill' },
  { name: 'max-read-bytes', kind: 'value', arg: '<n>', group: 'advanced', commands: TURN_COMMANDS, help: 'Cap on one file read or edit (default 2097152; JJH_MAX_READ_BYTES)' },
  { name: 'max-glob-results', kind: 'value', arg: '<n>', group: 'advanced', commands: TURN_COMMANDS, help: 'Cap on fs_glob matches (default 500; JJH_MAX_GLOB_RESULTS)' },
  { name: 'tool-concurrency', kind: 'value', arg: '<n>', group: 'advanced', commands: TURN_COMMANDS, help: 'Max tool calls run concurrently per step (1 = sequential; default 4)' },
  { name: 'max-steps', kind: 'value', arg: '<n>', group: 'advanced', commands: [...TURN_COMMANDS, 'smoke'], help: 'Step cap per turn' },
  { name: 'max-cost', kind: 'value', arg: '<usd>', group: 'core', commands: TURN_COMMANDS, help: 'Session spend cap in USD (or JJH_MAX_COST); stops across turns and subagents' },
  { name: 'max-continuations', kind: 'value', arg: '<n>', group: 'advanced', commands: TURN_COMMANDS, help: 'Continuation cap after a truncated or incomplete turn' },
  { name: 'max-attempts', kind: 'value', arg: '<n>', group: 'advanced', commands: [...TURN_COMMANDS, 'smoke'], help: 'LLM retry attempts' },
  { name: 'base-delay-ms', kind: 'value', arg: '<n>', group: 'advanced', commands: [...TURN_COMMANDS, 'smoke'], help: 'LLM retry base delay in milliseconds' },
  { name: 'verify-argv', kind: 'value', arg: '<json>', group: 'advanced', commands: TURN_COMMANDS, help: 'Post-edit verification argv array' },
  { name: 'verifyArgv', kind: 'value', group: 'advanced', commands: TURN_COMMANDS },
  { name: 'require-tool', kind: 'multi', arg: '<name>', group: 'advanced', commands: ['run', 'replay'], help: 'Require latest result from this run to succeed (run/replay, repeatable)' },
  { name: 'jj-bin', kind: 'value', arg: '<path>', group: 'advanced', commands: [...TURN_COMMANDS, 'doctor', 'smoke'], help: 'Path to jj binary (default JJH_JJ_BIN or jj on PATH)' },
  { name: 'rtk', kind: 'value', arg: 'auto|on|off', values: ['auto', 'on', 'off'], group: 'advanced', commands: TURN_COMMANDS, help: 'Route local process commands through RTK (default auto)' },
  { name: 'rtk-bin', kind: 'value', arg: '<path>', group: 'advanced', commands: TURN_COMMANDS, help: 'RTK binary name or path (default rtk; or JJH_RTK_BIN)' },
  { name: 'rtk-timeout-ms', kind: 'value', arg: '<n>', group: 'advanced', commands: TURN_COMMANDS, help: 'Timeout for one rtk rewrite probe (default 2000)' },
  { name: 'jj-snapshot', kind: 'boolean', group: 'advanced', commands: TURN_COMMANDS, help: 'Capture pre-mutation jj operation ID into the session log' },
  { name: 'rollback-on-verify-fail', kind: 'boolean', group: 'advanced', commands: TURN_COMMANDS, help: 'Restore pre-mutation jj op if verification fails or run aborts' },
  { name: 'rollback-scope', kind: 'value', arg: '<s>', values: ['turn', 'mutation'], group: 'advanced', commands: TURN_COMMANDS, help: 'turn (default): restore the turn baseline; mutation: undo newest edits one by one until verify passes' },
  { name: 'goal', kind: 'value', arg: '<text>', group: 'advanced', commands: TURN_COMMANDS, help: 'Goal metadata' },
  { name: 'session-dir', kind: 'value', arg: '<dir>', group: 'advanced', commands: [...TURN_COMMANDS, 'sessions', 'doctor', 'smoke'], help: 'Session directory (default ~/.jjh/sessions)' },
  { name: 'skip-repair', kind: 'boolean', group: 'advanced', commands: TURN_COMMANDS, help: 'Skip crash-safe tool pairing repair on resume' },
  { name: 'no-seal', kind: 'boolean', group: 'advanced', commands: TURN_COMMANDS, help: 'Leave the session unsealed so it can be resumed' },
  { name: 'no-hooks', kind: 'boolean', group: 'advanced', commands: TURN_COMMANDS, help: 'Disable user lifecycle hooks (pre-tool, post-tool, on-stop)' },
  { name: 'trust-project', kind: 'boolean', group: 'advanced', commands: [...TURN_COMMANDS, 'doctor'], help: 'Use this project\'s .jjh/mcp.json, .jjh/hooks.json and detected check script without asking (they start programs)' },
  { name: 'online', kind: 'boolean', group: 'advanced', commands: ['doctor'], help: 'doctor: validate the API key against the provider' },
  { name: 'out', kind: 'value', arg: '<file>', group: 'advanced', commands: ['scrub'], help: 'scrub: write the scrubbed session here' },
  { name: 'now', kind: 'value', arg: '<iso>', group: 'advanced', commands: ['scrub', 'sessions', 'memory'], help: 'Override the current time for scrub/sessions/memory' },
  { name: 'older-than', kind: 'value', arg: '<days>', group: 'advanced', commands: ['sessions', 'memory'], help: 'sessions list / memory prune: older than this many days' },
  { name: 'limit', kind: 'value', arg: '<n>', group: 'advanced', commands: ['sessions'], help: 'sessions list: max sessions to show (default 20; 0 for all)' },
  { name: 'apply', kind: 'boolean', group: 'advanced', commands: ['sessions', 'memory'], help: 'sessions/memory prune: write changes (default is a dry run)' },
  { name: 'include-unsealed', kind: 'boolean', group: 'advanced', commands: ['sessions'], help: 'sessions prune: also consider unsealed sessions' },
  { name: 'global', kind: 'boolean', group: 'advanced', commands: ['memory'], help: 'memory: target global ~/.jjh/memory.md instead of project .jjh/memory.md' },
  { name: 'project', kind: 'boolean', group: 'advanced', commands: ['memory'], help: 'memory list: show only project .jjh/memory.md' },
  { name: 'keep', kind: 'value', arg: '<n>', group: 'advanced', commands: ['memory'], help: 'memory prune: keep only the newest N entries' },
  { name: 'match', kind: 'value', arg: '<text>', group: 'advanced', commands: ['memory'], help: 'memory prune: remove entries containing this text' },
  { name: 'index', kind: 'value', arg: '<n>', group: 'advanced', commands: ['memory'], help: 'memory prune: remove entry number N (1-based)' },
  { name: 'clear', kind: 'boolean', group: 'advanced', commands: ['memory'], help: 'memory prune: remove all entries' },
];
const OPTIONS_BY_NAME = new Map(CLI_OPTIONS.map((opt) => [opt.name, opt]));
const BOOLEAN = new Set(CLI_OPTIONS.filter((opt) => opt.kind === 'boolean').map((opt) => opt.name));
// `--grant` was accepted but never read by the CLI (grants are session events), so it is now unknown.
const MULTI = new Set(CLI_OPTIONS.filter((opt) => opt.kind === 'multi').map((opt) => opt.name));
const VALUE = new Set(CLI_OPTIONS.filter((opt) => opt.kind === 'value').map((opt) => opt.name));
const EMPTY_UNSAFE = ['verify-argv', 'verifyArgv', 'exec-allowlist', 'script', 'allowed-tools', 'disallowed-tools', 'fallback-model'];
const PROVIDERS = new Set(['mock', 'replay', 'openai', 'anthropic', 'venice']);
const LIVE_SMOKE_PROVIDERS = new Set(['openai', 'anthropic', 'venice']);

const CLI_COMMANDS = [
  {
    name: 'run',
    summary: 'Run one turn with a provider (headless; alias: -p)',
    usage: ['jjh run "<prompt>" [options]', 'jjh -p "<prompt>" [options]'],
  },
  {
    name: 'chat',
    summary: 'Interactive multi-turn REPL',
    usage: ['jjh chat [options]'],
  },
  {
    name: 'tui',
    summary: 'Full-screen terminal UI (default when running `jjh` in a TTY)',
    usage: ['jjh tui [prompt] [options]', 'jjh [prompt] [options]'],
  },
  {
    name: 'config',
    summary: 'Manage user defaults (~/.jjh/config.json; never stores API keys)',
    usage: [
      'jjh config [list] [--config <file>] [--json]',
      'jjh config get <key> [--config <file>] [--json]',
      'jjh config set <key> <value> [--config <file>] [--json]',
      'jjh config unset <key> [--config <file>] [--json]',
      'jjh config path [--config <file>] [--json]',
    ],
  },
  {
    name: 'memory',
    summary: 'Manage plain Markdown memory (~/.jjh/memory.md and .jjh/memory.md)',
    usage: [
      'jjh memory [list] [--global|--project] [--workspace <dir>] [--memory <file>] [--json]',
      'jjh memory add <fact...> [--global] [--workspace <dir>] [--memory <file>] [--json]',
      'jjh memory prune [--older-than <days>|--keep <n>|--match <text>|--index <n>|--clear] [--apply] [--global] [--workspace <dir>] [--json]',
      'jjh memory path [--global] [--workspace <dir>] [--memory <file>] [--json]',
    ],
  },
  {
    name: 'theme',
    summary: 'List, switch, preview, or export CLI color themes (nexora, phoenix, custom)',
    usage: [
      'jjh theme list [--json]',
      'jjh theme set <nexora|phoenix|auto|name>',
      'jjh theme preview [name] [--width <n>]',
      'jjh theme export <alacritty|windows-terminal|iterm2|starship|bat|delta> [name]',
    ],
  },
  {
    name: 'demo',
    summary: 'Render the design-system demo screen in the active theme',
    usage: ['jjh demo [--theme <name>] [--width <n>]'],
  },
  {
    name: 'replay',
    summary: 'Deterministic offline replay + validator',
    usage: ['jjh replay --fixture <file> [options]'],
  },
  {
    name: 'validate',
    summary: 'Replay-validate a session log',
    usage: ['jjh validate <session.jsonl> [--json]'],
  },
  {
    name: 'scrub',
    summary: 'Apply retention windows to one session log',
    usage: ['jjh scrub <session.jsonl> [--out <file>] [--now <iso>] [--retention <file>] [--pinned] [--json]'],
  },
  {
    name: 'sessions',
    summary: 'List, inspect, validate, or prune saved sessions',
    usage: [
      'jjh sessions list [--limit <n>] [--older-than <days>] [--workspace <dir>] [--session-dir <dir>] [--json]',
      'jjh sessions inspect <id|path> [--session-dir <dir>] [--json]',
      'jjh sessions validate [--session-dir <dir>] [--json]',
      'jjh sessions prune [--apply] [--include-unsealed] [--retention <file>] [--now <iso>] [--session-dir <dir>] [--json]',
    ],
  },
  {
    name: 'doctor',
    summary: 'Check Node, jj, workspace, Docker, session dir, model, and API key',
    usage: ['jjh doctor [--provider <p>] [--online] [--workspace <dir>] [--json]'],
  },
  {
    name: 'tools',
    summary: 'List built-in tools and permission tiers',
    usage: ['jjh tools [--json]'],
  },
  {
    name: 'smoke',
    summary: 'Live provider smoke test (default openai; requires that provider key)',
    usage: ['jjh smoke [--provider openai|anthropic|venice] [--json]'],
  },
  {
    name: 'completion',
    summary: 'Print shell completion script for zsh, bash, or fish',
    usage: ['jjh completion <zsh|bash|fish>'],
  },
  {
    name: 'help',
    summary: 'Show top-level or command-specific help',
    usage: ['jjh help [command] [--all]'],
  },
  {
    name: 'version',
    summary: 'Show version',
    usage: ['jjh version', 'jjh -v'],
  },
];
const COMMANDS_BY_NAME = new Map(CLI_COMMANDS.map((c) => [c.name, c]));
const KNOWN_COMMANDS = new Set(COMMANDS_BY_NAME.keys());

function optionAllowedForCommand(opt, command) {
  return opt.commands === 'all' || opt.commands.includes(command);
}

function formatOptionHelp(opt) {
  const names = opt.alias ? `-${opt.alias}, --${opt.name}` : `--${opt.name}`;
  const flag = opt.arg ? `${names} ${opt.arg}` : names;
  const padded = flag.length >= 24 ? `${flag} ` : flag.padEnd(24);
  return `  ${padded}${opt.help}`;
}

export function formatHelp({ all = false } = {}) {
  const coreLines = CLI_OPTIONS.filter((opt) => opt.help && opt.group === 'core').map(formatOptionHelp);
  const advLines = all
    ? CLI_OPTIONS.filter((opt) => opt.help && opt.group === 'advanced').map(formatOptionHelp)
    : [];
  const optionsSection = all
    ? `Core options:\n${coreLines.join('\n')}\n\nAdvanced options:\n${advLines.join('\n')}`
    : `Core options:\n${coreLines.join('\n')}\n\nRun "jjh -h --all" for all options, or "jjh <command> -h" for command-specific help.`;
  return `jjh — confined coding-agent harness (TheHarnesGuide.md)

Usage:
  jjh [prompt] [options]                  Start interactive TUI (optional initial prompt)
  jjh -p "<prompt>" [options]             Headless one-shot run (reads piped stdin; alias for run)
  jjh -c [-p "<prompt>"] [options]        Continue the latest session for this workspace
  jjh -r [id|file] [--fork-session]       Resume or fork a session (omit id in a TTY for a picker)
  jjh run "<prompt>" [options]            Run one turn with a provider
  jjh chat [options]                      Interactive multi-turn REPL
  jjh tui [prompt] [options]              Full-screen terminal UI
  jjh config [list|get|set|unset|path]    Manage user defaults (~/.jjh/config.json; never stores API keys)
  jjh memory [list|add|prune|path]        Manage plain Markdown memory (~/.jjh/memory.md & .jjh/memory.md)
  jjh theme [list|set|preview|export]     List, switch, preview, or export CLI color themes
  jjh demo [--theme <name>]               Render the design-system demo screen
  jjh replay --fixture <file> [options]   Deterministic offline replay + validator
  jjh validate <session.jsonl> [--json]   Replay-validate a session log
  jjh scrub <session.jsonl> [options]     Apply retention windows to one session log
  jjh sessions <list|inspect|validate|prune> [options]
  jjh doctor [--provider p] [--online]    Check Node, jj, workspace, Docker, session dir, and API key
  jjh tools [--json]                      List tools and permission tiers
  jjh smoke [--provider p] [--json]       Live provider smoke test (openai|anthropic|venice)
  jjh completion <zsh|bash|fish>          Print shell completion script

${optionsSection}

Exit codes: 0 ok, 1 run error, 2 usage/misconfiguration, 130 aborted.
Options take a value as "--name value" or "--name=value". Put "--" before a one-word prompt shaped like a flag.
`;
}

export function formatCommandHelp(commandName) {
  const cmd = COMMANDS_BY_NAME.get(commandName);
  if (!cmd) throw new CliError(`unknown command: ${commandName} (see jjh --help)`);
  const validOpts = CLI_OPTIONS.filter((opt) => opt.help && optionAllowedForCommand(opt, commandName));
  const coreOpts = validOpts.filter((opt) => opt.group === 'core');
  const advOpts = validOpts.filter((opt) => opt.group === 'advanced');
  const usageBlock = cmd.usage.map((u) => `  ${u}`).join('\n');
  let optsBlock;
  if (coreOpts.length && advOpts.length) {
    optsBlock = `Options:\n${coreOpts.map(formatOptionHelp).join('\n')}\n\nAdvanced options:\n${advOpts.map(formatOptionHelp).join('\n')}`;
  } else {
    optsBlock = `Options:\n${validOpts.map(formatOptionHelp).join('\n')}`;
  }
  return `jjh ${cmd.name} — ${cmd.summary}

Usage:
${usageBlock}

${optsBlock}
`;
}

export function assertCommandOptions(command, opts) {
  for (const name of Object.keys(opts)) {
    if (name === '_' || name === 'help') continue;
    const opt = OPTIONS_BY_NAME.get(name);
    if (!opt) continue;
    if (!optionAllowedForCommand(opt, command)) {
      throw new CliError(`--${name} is not valid for "${command}" (see jjh ${command} -h)`);
    }
  }
}

// A mistyped flag (--workspce, --max-step) would otherwise be dropped silently and the run would
// proceed with defaults, so unknown options are a usage error.
export function assertKnownOptions(opts) {
  for (const name of Object.keys(opts)) {
    if (name === '_' || BOOLEAN.has(name) || MULTI.has(name) || VALUE.has(name)) continue;
    throw new CliError(`unknown option --${name} (see jjh --help)`);
  }
  // parseArgs stores `true` for a value option with no value (`--max-steps --json`, trailing `--api-key`).
  // Left alone it becomes Number(true) === 1, a truthy "key", or a TypeError deep in path handling.
  // --retention keeps its own message; bare --resume/-r triggers the interactive picker in a TTY.
  for (const name of VALUE) {
    if (name !== 'retention' && name !== 'resume' && opts[name] === true) throw new CliError(`--${name} requires a value`);
  }
  // Same for repeatable options: a bare `--pin` is stored as [true].
  for (const name of MULTI) {
    if (opts[name]?.includes(true)) throw new CliError(`--${name} requires a value`);
  }
  // An empty value is just as dangerous for options that gate behavior: the consumers test truthiness,
  // so `--verify-argv ""` would silently skip verification and `--exec-allowlist ""` would silently
  // widen to the default allowlist.
  for (const name of EMPTY_UNSAFE) {
    if (opts[name] === '' || (Array.isArray(opts[name]) && opts[name].includes(''))) {
      throw new CliError(`--${name} requires a non-empty value`);
    }
  }
}

// run/chat take no single-dash flags. `-api-key sk-...` or a typographic dash would otherwise be sent to
// the model as prompt text. Only flag-shaped tokens are rejected (dash(es), a letter, then word characters,
// optionally `=value`, no spaces), so prompts like "- list files" or "-5 is negative" still work.
// Arguments after `--` are literal. The message never echoes a value.
const DASH_LIKE = /^[-\u2010-\u2015\u2212]+[A-Za-z][\w-]*(?:=.*)?$/su;
export function assertNoStrayFlags(opts, startIndex = 1) {
  const literalFrom = opts.literalFrom ?? opts._.length;
  for (const arg of opts._.slice(startIndex, literalFrom)) {
    if (DASH_LIKE.test(arg)) {
      throw new CliError(`unexpected argument ${arg.split('=')[0]} (flags use --name; put -- before prompt text that starts with a dash)`);
    }
  }
}

// run/chat/tui never guess a provider: check --provider, then JJH_PROVIDER / ~/.jjh/config.json.
function resolveProvider(opts) {
  return opts.provider ?? resolveDefaultProvider({ configPath: opts.config }) ?? undefined;
}

function assertProvider(opts) {
  const provider = resolveProvider(opts);
  if (provider === undefined) {
    throw new CliError(
      `missing --provider (${[...PROVIDERS].join('|')}); pass --provider, set JJH_PROVIDER, or run "jjh config set provider <name>"`,
    );
  }
  if (!PROVIDERS.has(provider)) {
    throw new CliError(`unknown --provider ${provider} (expected ${[...PROVIDERS].join('|')})`);
  }
  return provider;
}

function resolveOutputFormat(opts, userConfig = {}) {
  const explicit = opts['output-format'];
  if (explicit !== undefined && !OUTPUT_FORMATS.has(explicit)) {
    throw new CliError(`unknown --output-format ${explicit} (expected ${[...OUTPUT_FORMATS].join('|')})`);
  }
  if (opts.json && explicit === 'text') {
    throw new CliError('--json cannot be combined with --output-format text');
  }
  if (explicit !== undefined) return explicit;
  if (opts.json) return 'stream-json';
  return userConfig.outputFormat ?? 'text';
}

function resolvePermissionMode(opts, userConfig = {}) {
  const mode = opts['permission-mode'] ?? userConfig.permissionMode ?? 'default';
  if (!PERMISSION_MODES.has(mode)) {
    throw new CliError(`unknown --permission-mode ${mode} (expected ${[...PERMISSION_MODES].join('|')})`);
  }
  return mode;
}

export class CliError extends Error {
  constructor(message, exit = EXIT.USAGE, code = 'CLI_USAGE') {
    super(message);
    this.exit = exit;
    this.code = code;
  }
}

const SHORT_BOOLEAN = new Map([
  ['-h', 'help'],
  ['-v', 'version'],
  ['-V', 'version'],
  ['-p', 'print'],
  ['-c', 'continue'],
]);
const SHORT_BOOL_CHARS = new Map([
  ['h', 'help'],
  ['v', 'version'],
  ['V', 'version'],
  ['p', 'print'],
  ['c', 'continue'],
]);
const COMBINED_SHORT_BOOL_RE = /^-[hVvcp]{2,}$/;
const COMBINED_SHORT_RESUME_RE = /^-[hVvcp]+r(?:=(.*))?$/;

function isShortFlagToken(token) {
  return (
    SHORT_BOOLEAN.has(token) ||
    token === '-r' ||
    token.startsWith('-r=') ||
    COMBINED_SHORT_BOOL_RE.test(token) ||
    COMBINED_SHORT_RESUME_RE.test(token)
  );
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
    if (SHORT_BOOLEAN.has(arg)) {
      options[SHORT_BOOLEAN.get(arg)] = true;
      continue;
    }
    if (COMBINED_SHORT_BOOL_RE.test(arg)) {
      for (const ch of arg.slice(1)) {
        options[SHORT_BOOL_CHARS.get(ch)] = true;
      }
      continue;
    }
    const combinedResume = COMBINED_SHORT_RESUME_RE.exec(arg);
    if (arg === '-r' || arg.startsWith('-r=') || combinedResume) {
      if (combinedResume) {
        const prefix = arg.slice(1, arg.indexOf('r'));
        for (const ch of prefix) options[SHORT_BOOL_CHARS.get(ch)] = true;
      }
      const value = combinedResume
        ? combinedResume[1]
        : (arg.startsWith('-r=') ? arg.slice(3) : undefined);
      if (value !== undefined) {
        options.resume = value;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--') || isShortFlagToken(next)) {
          options.resume = true;
        } else {
          i++;
          options.resume = next;
        }
      }
      continue;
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
      if (next === undefined || next.startsWith('--') || isShortFlagToken(next)) {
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

function makeApprovalPrompt({ yes = false, autoWrite = false, autoExec = false, permissionMode = 'default', io, rl, getSignal } = {}) {
  return async (req) => {
    if (permissionMode === 'plan') return 'deny';
    if (req.tier === 'write' && (yes || autoWrite || permissionMode === 'bypass' || permissionMode === 'acceptEdits')) {
      return 'allow_tool';
    }
    // Remote-mutating tools (jj_git_push) ALWAYS require explicit per-call approval: never auto-approve via bypass/--yes/--auto-exec.
    if (!req.remoteMutating && (req.tier === 'process' || req.tier === 'network') && (yes || autoExec || permissionMode === 'bypass')) {
      return 'allow_once';
    }
    // Non-interactive / missing io must fail closed with a clean deny (FIND-1).
    if (rl || io?.stdin?.isTTY) {
      const signal = getSignal?.();
      if (signal?.aborted) return 'deny';
      const own = !rl;
      const iface = rl ?? (await import('node:readline/promises')).createInterface({ input: io.stdin, output: io.stderr });
      try {
        // Show the actual change/command before asking, not just a path.
        for (const item of approvalPreview(req, { maxLines: 6 })) {
          const prefix = item.kind === 'add' ? '+' : item.kind === 'del' ? '-' : item.kind === 'cmd' ? '$' : ' ';
          io.stderr?.write?.(`  ${prefix} ${item.text}\n`);
        }
        const target =
          req.tier === 'write'
            ? `write ${req.path} (${req.tool})`
            : req.remoteMutating
              ? `REMOTE PUSH: ${(req.argv ?? [req.tool]).join(' ')}`
              : `${req.tier} call: ${(req.argv ?? [req.tool]).join(' ')}`;
        const choicesPrompt = req.remoteMutating
          ? `Approve ${target}? [y]once [n]o: `
          : `Approve ${target}? [y]once [a]lways [p]ath [n]o: `;
        const answer = (
          await iface.question(
            choicesPrompt,
            signal ? { signal } : undefined,
          )
        ).trim().toLowerCase();
        if (answer === 'y' || answer === 'yes') return 'allow_once';
        if (!req.remoteMutating && (answer === 'a' || answer === 'always')) return req.tier === 'write' ? 'allow_tool' : 'allow_once';
        if (!req.remoteMutating && (answer === 'p' || answer === 'path')) return 'allow_path';
        return 'deny';
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) return 'deny';
        throw err;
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
      configPath: opts.config,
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

async function readPipedStdin(io) {
  const stdin = io?.stdin;
  if (!stdin || stdin.isTTY) return '';
  if (typeof stdin[Symbol.asyncIterator] !== 'function') return '';
  if (stdin === process.stdin) {
    try {
      const st = fstatSync(0);
      if (!st.isFIFO() && !st.isFile()) return '';
    } catch {
      return '';
    }
  }
  const chunks = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function pickSessionInteractive(cfg, io, { listWorkspaceSessions, resolveSessionPath, SessionInventoryError }) {
  if (!io?.stdin?.isTTY) {
    throw new CliError('--resume (-r) without an id requires an interactive terminal (pass --resume <id|file> or --continue)');
  }
  const sessions = listWorkspaceSessions(cfg.sessionDir, { workspaceRoot: cfg.workspaceRoot, limit: 15 });
  if (sessions.length === 0) {
    throw new CliError(`no sessions found for workspace ${cfg.workspaceRoot} in ${cfg.sessionDir}`);
  }
  io.stderr.write(`Select a session to resume (${cfg.workspaceRoot}):\n`);
  sessions.forEach((s, i) => {
    const idx = String(i + 1).padStart(2);
    const shortId = String(s.sessionId ?? s.file).slice(0, 8);
    const when = String(s.createdAt ?? '').replace('T', ' ').slice(0, 16);
    const state = (s.sealed ? 'sealed' : 'open').padEnd(6);
    const ev = `${s.events} ev`.padEnd(6);
    const preview = s.preview ? `  "${s.preview}"` : '';
    io.stderr.write(`  ${idx}) ${shortId}  ${when}  ${state}  ${ev}  ${s.model ?? ''}${preview}\n`);
  });
  const { createInterface } = await import('node:readline/promises');
  const promptText = `Resume [1-${sessions.length}] (default 1, q to cancel): `;
  const hasStreamOutput = typeof io.stderr?.on === 'function';
  if (!hasStreamOutput) io.stderr.write(promptText);
  const rl = createInterface({
    input: io.stdin,
    output: hasStreamOutput ? io.stderr : undefined,
    terminal: Boolean(hasStreamOutput && io.stderr.isTTY),
  });
  let answer;
  try {
    answer = await rl.question(hasStreamOutput ? promptText : '');
  } catch {
    throw new CliError('session selection cancelled', EXIT.ABORTED, 'ABORTED');
  } finally {
    rl.close();
  }
  const trimmed = String(answer ?? '').trim();
  if (/^(q|quit|cancel)$/i.test(trimmed)) {
    throw new CliError('session selection cancelled', EXIT.ABORTED, 'ABORTED');
  }
  if (trimmed === '') return sessions[0];
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (n >= 1 && n <= sessions.length) return sessions[n - 1];
    throw new CliError(`invalid selection "${trimmed}" (expected 1-${sessions.length})`);
  }
  try {
    const path = resolveSessionPath(trimmed, cfg.sessionDir);
    const hit = sessions.find((s) => s.path === path);
    if (hit) return hit;
    const entries = readSession(path);
    return { path, sealed: entries.at(-1)?.type === 'session/seal' };
  } catch (err) {
    if (err instanceof SessionInventoryError) throw new CliError(err.message);
    throw err;
  }
}

async function resolveSessionContinuation(opts, io) {
  if (opts.continue && opts.resume !== undefined) {
    throw new CliError('cannot combine --continue (-c) with --resume (-r)');
  }
  if (!opts.continue && opts.resume === undefined) {
    if (opts['fork-session']) {
      throw new CliError('--fork-session requires --resume (-r) or --continue (-c)');
    }
    return { resumePath: undefined, forkFromPath: undefined };
  }
  const { SessionInventoryError, findLatestSession, listWorkspaceSessions, resolveSessionPath } = await import('../session/inventory.mjs');
  const cfg = Config.load({
    configPath: opts.config,
    workspaceRoot: opts.workspace,
    sessionDir: opts['session-dir'],
    lenientJjBin: true,
  });
  if (opts.continue) {
    const latest = findLatestSession(cfg.sessionDir, { workspaceRoot: cfg.workspaceRoot });
    if (!latest) {
      throw new CliError(`no sessions found for workspace ${cfg.workspaceRoot} in ${cfg.sessionDir}`);
    }
    if (latest.sealed || opts['fork-session']) {
      return { resumePath: undefined, forkFromPath: latest.path };
    }
    return { resumePath: latest.path, forkFromPath: undefined };
  }
  if (opts.resume === true) {
    const picked = await pickSessionInteractive(cfg, io, { listWorkspaceSessions, resolveSessionPath, SessionInventoryError });
    if (picked.sealed || opts['fork-session']) {
      return { resumePath: undefined, forkFromPath: picked.path };
    }
    return { resumePath: picked.path, forkFromPath: undefined };
  }
  let resolvedPath;
  try {
    resolvedPath = resolveSessionPath(opts.resume, cfg.sessionDir);
  } catch (err) {
    if (err instanceof SessionInventoryError) throw new CliError(err.message);
    throw err;
  }
  if (opts['fork-session']) {
    return { resumePath: undefined, forkFromPath: resolvedPath };
  }
  assertResumable(resolvedPath);
  return { resumePath: resolvedPath, forkFromPath: undefined };
}

function parseToolFilter(raw, flagName) {
  if (!raw || raw.length === 0) return undefined;
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    const parts = String(entry).split(',').map((s) => s.trim());
    if (parts.some((p) => !p)) {
      throw new CliError(`${flagName} requires comma-separated tool names with no empty entries`);
    }
    for (const p of parts) {
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
  }
  return out;
}

function loadCliImages(opts) {
  const raw = opts.image ?? [];
  if (raw.some((entry) => entry === true || entry === '')) {
    throw new CliError('--image requires a file path');
  }
  try {
    return loadImageAttachments(raw);
  } catch (err) {
    if (err instanceof AttachmentError) throw new CliError(err.message);
    throw err;
  }
}

function buildRuntimeOptions(opts, extra = {}) {
  if (opts['rollback-scope'] !== undefined && !['turn', 'mutation'].includes(opts['rollback-scope'])) {
    throw new CliError(`--rollback-scope must be "turn" or "mutation"; got ${opts['rollback-scope']}`);
  }
  const userConfig = loadUserConfig({ configPath: opts.config });
  const permissionMode = resolvePermissionMode(opts, userConfig);
  const prompt = extra.prompt ?? (opts._.slice(1).join(' ') || opts.prompt);
  const provider = opts.provider ?? extra.provider ?? resolveDefaultProvider({ configPath: opts.config }) ?? 'mock';
  if (provider === 'replay' && !opts.fixture) {
    throw new CliError('replay requires --fixture <path>');
  }
  const continuation = extra.continuation ?? { resumePath: opts.resume, forkFromPath: undefined };
  const options = {
    configPath: opts.config,
    workspaceRoot: opts.workspace,
    sessionPath: opts.session,
    resumePath: continuation.resumePath,
    forkFromPath: continuation.forkFromPath,
    provider,
    fixturePath: opts.fixture,
    recordFixturePath: opts.record,
    model: opts.model,
    fallbackModels: opts['fallback-model'],
    apiKey: opts['api-key'],
    baseUrl: opts['base-url'],
    headroomUrl: opts['headroom-url'],
    maxAttempts: num(opts['max-attempts'], undefined),
    baseDelayMs: num(opts['base-delay-ms'], undefined),
    contextWindow: num(opts['context-window'], undefined),
    compactionMargin: num(opts['compaction-margin'], undefined),
    recentTurns: num(opts['recent-turns'], undefined),
    toolResultMaxBytes: num(opts['tool-result-max-bytes'], undefined),
    toolConcurrency: num(opts['tool-concurrency'], undefined),
    maxReadBytes: num(opts['max-read-bytes'], undefined),
    maxGlobResults: num(opts['max-glob-results'], undefined),
    maxSteps: num(opts['max-steps'], undefined),
    maxCostUsd: opts['max-cost'] !== undefined ? opts['max-cost'] : undefined,
    maxContinuations: num(opts['max-continuations'], undefined),
    goal: opts.goal,
    pinned: opts.pinned,
    pinnedFiles: opts.pin ?? [],
    instructions: opts.instructions,
    skills: opts.skills,
    memory: opts.memory,
    risk: opts.risk,
    gatewayConfirmed: Boolean(opts.yes ?? extra.yes ?? permissionMode === 'bypass'),
    permissionMode,
    allowedTools: parseToolFilter(opts['allowed-tools'], '--allowed-tools'),
    disallowedTools: parseToolFilter(opts['disallowed-tools'], '--disallowed-tools'),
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
    hooksEnabled: opts['no-hooks'] ? false : undefined,
    trustProject: Boolean(opts['trust-project']),
    approvedProjectFiles: opts.approvedProjectFiles,
    prompt,
    initialPrompt: extra.initialPrompt,
    approvalPrompt: makeApprovalPrompt({
      yes: opts.yes ?? extra.yes ?? false,
      autoWrite: opts['auto-write'] ?? false,
      autoExec: opts['auto-exec'] ?? false,
      permissionMode,
      io: extra.io,
    }),
  };
  if (opts['exec-allowlist']) {
    options.execAllowlist = String(opts['exec-allowlist'])
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const readJsonOption = (flag, filePath, code = 'CLI_USAGE') => {
    try {
      return JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (err) {
      throw new CliError(`${flag} ${filePath}: ${err.code === 'ENOENT' ? 'file not found' : err.message}`, EXIT.USAGE, code);
    }
  };
  if (opts['skill-policy'] !== undefined) {
    options.skillPolicy = readJsonOption('--skill-policy', opts['skill-policy'], 'SKILL_POLICY_INVALID');
  }
  if (opts.script) {
    options.script = readJsonOption('--script', opts.script);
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
  const userConfig = loadUserConfig({ configPath: opts.config });
  const outputFormat = resolveOutputFormat(opts, userConfig);
  const continuation = await resolveSessionContinuation(opts, io);
  const basePrompt = extra.prompt ?? (opts._.slice(1).join(' ') || opts.prompt || '');
  const stdinText = extra.readStdin ? await readPipedStdin(io) : '';
  const combinedPrompt = basePrompt && stdinText
    ? `${basePrompt}\n\n${stdinText}`
    : (basePrompt || stdinText || undefined);
  // Forward CLI io so approval prompts can detect TTY without throwing (FIND-1).
  const { options, prompt } = buildRuntimeOptions(opts, { ...extra, io, continuation, prompt: combinedPrompt });
  const attachments = loadCliImages(opts);
  if (!prompt && attachments.length === 0 && options.provider !== 'replay') {
    throw new CliError('missing prompt (usage: jjh -p "prompt" or jjh run "prompt")');
  }
  const requiredTools = [...new Set(opts['require-tool'] ?? [])];
  if (requiredTools.length) {
    const [{ createToolRegistry }, { createBuiltinTools }] = await Promise.all([
      import('../tools/registry.mjs'),
      import('../tools/builtin.mjs'),
    ]);
    const toolNames = createToolRegistry(createBuiltinTools()).names();
    const allowedSet = options.allowedTools ? new Set(options.allowedTools) : null;
    const disallowedSet = options.disallowedTools ? new Set(options.disallowedTools) : null;
    for (const name of requiredTools) {
      const isMcp = name === 'mcp' || name === 'mcp__*' || name.startsWith('mcp__');
      if (!toolNames.includes(name) && !isMcp) throw new CliError(`--require-tool expects a known tool; got ${name}`);
      if (allowedSet && !toolFilterMatches([...allowedSet], name)) {
        throw new CliError(`--require-tool ${name} cannot be satisfied because it is excluded by --allowed-tools/--disallowed-tools`);
      }
      if (disallowedSet && toolFilterMatches([...disallowedSet], name)) {
        throw new CliError(`--require-tool ${name} cannot be satisfied because it is excluded by --allowed-tools/--disallowed-tools`);
      }
    }
  }
  const [{ createRuntime }, { boundEvent }, { validateReplay }] = await Promise.all([
    import('../runtime/wire.mjs'),
    import('../session/log.mjs'),
    import('../session/derive.mjs'),
  ]);
  const checks = new Map(requiredTools.map((name) => [name, { name, status: 'missing', exitCode: null }]));
  let verification = null;
  let rollback = null;
  const runtime = createRuntime(options);
  let runtimeClosed = false;
  const closeRuntime = async () => {
    if (runtimeClosed) return;
    runtimeClosed = true;
    try {
      await runtime.close?.();
    } catch {
      /* closing an MCP child must not mask the run result */
    }
  };
  if (options.provider === 'replay' && extra.assertExhausted) runtime.inner.assertExhausted = true;
  const streamJson = outputFormat === 'stream-json';
  const singleJson = outputFormat === 'json';
  const jsonOutput = streamJson || singleJson;
  runtime.session.subscribe((event) => {
    const d = event.data;
    if (event.type === 'tool/result' && checks.has(d.name)) {
      const command = d.meta?.command;
      const status = d.denied ? 'denied'
        : d.isError || d.aborted || (command && (command.exitCode !== 0 || command.timedOut || command.aborted))
          ? 'failed' : 'passed';
      checks.set(d.name, { name: d.name, status, exitCode: command?.exitCode ?? null });
    } else if (event.type === 'verify/result' && d.phase !== 'rollback_probe') {
      verification = d.skipped
        ? { status: 'not_run', exitCode: null, reason: d.error?.message }
        : { status: d.ok ? 'passed' : 'failed', exitCode: d.exitCode, attempt: d.attempt };
      if (d.skipped) io.stderr?.write?.(`note: ${d.error?.message}\n`);
    } else if (event.type === 'jj/rollback') {
      rollback = { status: d.ok ? 'passed' : 'failed', exitCode: d.exitCode };
    }
    if (streamJson) writeLine(io, JSON.stringify(boundEvent(event, { maxString: 512, maxArray: 16 })));
  });
  if (streamJson) {
    writeLine(io, JSON.stringify({ type: 'session', sessionId: runtime.session.header.sessionId, path: runtime.session.path }));
  }
  const controller = new AbortController();
  const onSigInt = () => controller.abort();
  process.once('SIGINT', onSigInt);
  let effectivePrompt = prompt;
  if (typeof effectivePrompt === 'string' && effectivePrompt.trim().startsWith('/') && runtime.customCommands?.length) {
    const { resolveCustomCommand } = await import('../runtime/commands.mjs');
    const matched = resolveCustomCommand(effectivePrompt, runtime.customCommands);
    if (matched) effectivePrompt = matched.prompt;
  }
  let result;
  try {
    result = await runtime.run({ text: effectivePrompt ?? '', attachments, signal: controller.signal });
  } catch (err) {
    if (jsonOutput) {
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
    await closeRuntime();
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
  const cost = runtime.costSummary?.() ?? null;
  if (jsonOutput) {
    writeLine(
      io,
      JSON.stringify({
        type: 'final',
        ok: exitCode === EXIT.OK,
        exitCode,
        sessionId: runtime.session.header.sessionId,
        ...(runtime.session.header.parentSessionId ? { parentSessionId: runtime.session.header.parentSessionId } : {}),
        sessionPath: runtime.session.path,
        text: result.text,
        stopReason: result.stopReason,
        steps: result.steps,
        validationOk: validation.ok,
        requiredChecks,
        verification: verification ?? (options.verifyArgv ? { status: 'not_run', exitCode: null } : null),
        rollback,
        ...(cost ? { cost } : {}),
      }),
    );
  } else {
    if (result.text) writeLine(io, result.text);
    io.stderr.write(`session: ${runtime.session.path}\n`);
    if ((result.stopReason === 'max_cost' || result.stopReason === 'max_cost_rolled_back') && cost) {
      io.stderr.write(`budget exceeded: ${formatUsd(cost.spentUsd)} / ${formatUsd(cost.maxCostUsd)}\n`);
    }
    if (validation && !validation.ok) {
      io.stderr.write(`validation failed: ${validation.errors.map((e) => e.message).join('; ')}\n`);
    }
    for (const check of unsatisfied) io.stderr.write(`required tool ${check.name}: ${check.status}\n`);
    if (result.error) io.stderr.write(`error: ${result.error.code}: ${redactText(opts, result.error.message)}\n`);
  }
  await closeRuntime();
  return { exitCode, result, runtime, validation };
}

async function replayCommand(opts, io) {
  if (!opts.fixture) throw new CliError('replay requires --fixture <path>');
  const { loadFixture } = await import('../llm/fixture.mjs');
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
      'cannot resume a sealed session in place; use --continue (-c) or --resume <id> --fork-session to continue in a new linked session, or create the original with --no-seal',
    );
  }
}

async function validateCommand(opts, io) {
  const { validateReplay } = await import('../session/derive.mjs');
  const entries = readSession(opts._[1] ?? opts.session);
  const report = validateReplay(entries);
  if (opts.json) writeLine(io, JSON.stringify(report));
  else writeLine(io, report.ok ? `OK (${report.checks.length} checks)` : `FAILED (${report.errors.length} errors)`);
  if (!report.ok && !opts.json) for (const err of report.errors) io.stderr.write(`- ${err.message}\n`);
  return report.ok ? EXIT.OK : EXIT.RUN_ERROR;
}

// --retention wins over JJH_RETENTION_POLICY so a one-off scrub can use other windows without touching env.
async function resolveScrubPolicy(opts) {
  if (opts.retention === undefined) return Config.load({ workspaceRoot: opts.workspace, lenientJjBin: true }).retention;
  if (opts.retention === true) throw new CliError('--retention requires a JSON file path');
  let overrides;
  try {
    overrides = JSON.parse(readFileSync(opts.retention, 'utf8'));
  } catch (err) {
    throw new CliError(`--retention ${opts.retention}: ${err.code === 'ENOENT' ? 'file not found' : 'not valid JSON'}`);
  }
  const { resolveRetentionPolicy } = await import('../session/retention.mjs');
  return resolveRetentionPolicy(overrides);
}

async function scrubCommand(opts, io) {
  const { applyRetention } = await import('../session/retention.mjs');
  const entries = readSession(opts._[1] ?? opts.session);
  const now = opts.now ? Date.parse(opts.now) : Date.now();
  if (Number.isNaN(now)) throw new CliError(`invalid --now: ${opts.now}`);
  const policy = await resolveScrubPolicy(opts);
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

async function sessionsCommand(opts, io) {
  const {
    SessionInventoryError,
    inspectSession,
    listSessions,
    pruneSessions,
    resolveSessionPath,
    validateSessions,
  } = await import('../session/inventory.mjs');
  const action = opts._[1];
  const dir = opts['session-dir'] ?? Config.load({ workspaceRoot: opts.workspace, lenientJjBin: true }).sessionDir;
  const now = parseNow(opts);
  try {
    switch (action) {
      case 'list': {
        const olderThanDays = opts['older-than'] === undefined ? undefined : num(opts['older-than']);
        const limit = opts.limit === undefined ? 20 : num(opts.limit);
        if (!Number.isInteger(limit) || limit < 0) {
          throw new CliError('--limit must be a non-negative integer (0 for all)');
        }
        const rows = listSessions(dir, {
          olderThanDays,
          workspaceRoot: typeof opts.workspace === 'string' ? opts.workspace : undefined,
          now,
        });
        const shown = limit === 0 ? rows : rows.slice(0, limit);
        const truncated = shown.length < rows.length;
        if (opts.json) {
          writeLine(io, JSON.stringify({
            dir,
            total: rows.length,
            limit: limit === 0 ? null : limit,
            truncated,
            sessions: shown,
          }));
        } else if (rows.length === 0) {
          writeLine(io, `no sessions in ${dir}`);
        } else {
          for (const r of shown) {
            if (r.error) writeLine(io, `${pad(r.file, 44)} ERROR ${r.error}`);
            else writeLine(io, `${pad(r.sessionId, 38)} ${pad(r.createdAt, 25)} ${pad(r.sealed ? 'sealed' : 'open', 7)} ${pad(`${r.events} ev`, 8)} ${r.model}${r.pinned ? ' pinned' : ''}`);
          }
          if (truncated) {
            writeLine(io, `showing ${shown.length} of ${rows.length} sessions (use --limit 0 to show all)`);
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
        const policy = await resolveScrubPolicy(opts);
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

function configCommand(opts, io) {
  const action = opts._[1] ?? 'list';
  const path = resolveConfigPath({ configPath: opts.config });
  const json = Boolean(opts.json) || opts['output-format'] === 'json' || opts['output-format'] === 'stream-json';
  switch (action) {
    case 'path': {
      if (json) writeLine(io, JSON.stringify({ path }));
      else writeLine(io, path ?? '(disabled)');
      return EXIT.OK;
    }
    case 'list': {
      const config = loadUserConfig({ configPath: opts.config });
      if (json) writeLine(io, JSON.stringify({ path, config }));
      else {
        writeLine(io, `config: ${path ?? '(disabled)'}`);
        const entries = Object.entries(config);
        if (entries.length === 0) writeLine(io, '(no defaults configured)');
        else for (const [k, v] of entries) writeLine(io, `  ${pad(k, 16)} ${typeof v === 'object' ? JSON.stringify(v) : v}`);
      }
      return EXIT.OK;
    }
    case 'get': {
      const key = opts._[2];
      if (!key) throw new CliError('config get requires a key (e.g. jjh config get provider)');
      if (!USER_CONFIG_KEYS.has(key)) {
        throw new CliError(`unknown config key "${key}" (allowed: ${[...USER_CONFIG_KEYS].join(', ')})`);
      }
      const config = loadUserConfig({ configPath: opts.config });
      const value = config[key] ?? null;
      if (json) writeLine(io, JSON.stringify({ key, value }));
      else if (value !== null) writeLine(io, typeof value === 'object' ? JSON.stringify(value) : value);
      return EXIT.OK;
    }
    case 'set': {
      const key = opts._[2];
      const value = opts._[3];
      if (!key || value === undefined) throw new CliError('config set requires <key> <value> (e.g. jjh config set provider venice)');
      const saved = saveUserConfig({ [key]: value }, { configPath: opts.config });
      if (json) writeLine(io, JSON.stringify({ path: saved.path, key, value: saved.config[key] }));
      else {
        const display = typeof saved.config[key] === 'object' ? JSON.stringify(saved.config[key]) : saved.config[key];
        writeLine(io, `set ${key}=${display} (${saved.path})`);
      }
      return EXIT.OK;
    }
    case 'unset': {
      const key = opts._[2];
      if (!key) throw new CliError('config unset requires a key');
      const saved = saveUserConfig({ [key]: null }, { configPath: opts.config });
      if (json) writeLine(io, JSON.stringify({ path: saved.path, unset: key }));
      else writeLine(io, `unset ${key} (${saved.path})`);
      return EXIT.OK;
    }
    default:
      throw new CliError('config requires an action: list | get <key> | set <key> <value> | unset <key> | path');
  }
}

async function doctorCommand(opts, io) {
  const { runDoctor } = await import('../runtime/doctor.mjs');
  const provider = opts.provider ?? resolveDefaultProvider({ configPath: opts.config }) ?? undefined;
  const config = Config.load({ configPath: opts.config, lenientJjBin: true, workspaceRoot: opts.workspace, provider, model: opts.model, apiKey: opts['api-key'], baseUrl: opts['base-url'], headroomUrl: opts['headroom-url'], jjBin: opts['jj-bin'], sandbox: opts.sandbox, dockerBin: opts['docker-bin'], sessionDir: opts['session-dir'], memory: opts.memory, trustProject: Boolean(opts['trust-project']) });
  const report = await runDoctor(config, { online: Boolean(opts.online) });
  if (opts.json) writeLine(io, JSON.stringify(report));
  else {
    for (const c of report.checks) writeLine(io, `${pad(c.status.toUpperCase(), 5)} ${pad(c.name, 12)} ${c.detail}`);
    writeLine(io, report.ok ? 'doctor: all required checks passed' : 'doctor: required checks failed');
  }
  return resolveOk(report.ok);
}

function memoryCommand(opts, io) {
  const action = opts._[1] ?? 'list';
  const cfg = Config.load({
    configPath: opts.config,
    workspaceRoot: opts.workspace,
    memory: opts.memory,
    lenientJjBin: true,
  });
  const nowOpt = opts.now !== undefined ? () => new Date(opts.now) : () => new Date();
  if (opts.global && opts.project) {
    throw new CliError('cannot combine --global and --project');
  }
  switch (action) {
    case 'list': {
      const scope = opts.global ? 'global' : opts.project ? 'project' : 'all';
      const sources = listMemorySources(cfg, { scope });
      if (opts.json) {
        writeLine(io, JSON.stringify({ disabled: cfg.memory === null, sources }));
      } else if (cfg.memory === null) {
        writeLine(io, 'memory: disabled (--memory none or JJH_MEMORY=off)');
      } else {
        for (const s of sources) {
          const capNote = s.truncated ? ' [TRUNCATED]' : '';
          writeLine(io, `[${s.scope}] ${s.displayPath} (${s.bytes}/${s.maxBytes} bytes${capNote})`);
          if (!s.exists || s.entries.length === 0) {
            writeLine(io, '  (empty)');
          } else {
            for (const entry of s.entries) {
              const dateTag = entry.date ? `[${entry.date}] ` : '';
              writeLine(io, `  ${entry.index}. ${dateTag}${entry.text}`);
            }
          }
        }
      }
      return EXIT.OK;
    }
    case 'path': {
      const target = resolveWritableMemoryTarget(cfg, { global: Boolean(opts.global) });
      if (opts.json) writeLine(io, JSON.stringify(target));
      else writeLine(io, target.path);
      return EXIT.OK;
    }
    case 'add': {
      const fact = opts._.slice(2).join(' ').trim();
      if (!fact) throw new CliError('memory add requires a fact: jjh memory add "<fact>" [--global]');
      const target = resolveWritableMemoryTarget(cfg, { global: Boolean(opts.global) });
      const res = appendMemoryFact(target.path, fact, {
        now: nowOpt,
        isProject: target.isProject,
        workspaceRoot: cfg.workspaceRoot,
        redactor: cfg.redactor,
      });
      if (opts.json) writeLine(io, JSON.stringify({ scope: target.scope, displayPath: target.displayPath, ...res }));
      else writeLine(io, `remembered (${target.scope}: ${target.displayPath}): ${res.line}`);
      return EXIT.OK;
    }
    case 'prune': {
      const target = resolveWritableMemoryTarget(cfg, { global: Boolean(opts.global) });
      const keep = opts.keep !== undefined ? num(opts.keep, undefined) : undefined;
      const olderThanDays = opts['older-than'] !== undefined ? num(opts['older-than'], undefined) : undefined;
      const index = opts.index !== undefined ? num(opts.index, undefined) : undefined;
      const res = pruneMemoryFile(target.path, {
        keep,
        olderThanDays,
        match: opts.match,
        index,
        clear: Boolean(opts.clear),
        now: nowOpt,
        apply: Boolean(opts.apply),
      });
      if (opts.json) {
        writeLine(io, JSON.stringify({ scope: target.scope, displayPath: target.displayPath, ...res }));
      } else if (!res.exists) {
        writeLine(io, `${target.displayPath}: file does not exist (nothing to prune)`);
      } else if (res.removedCount === 0) {
        writeLine(io, `${target.displayPath}: no matching entries (${res.beforeCount} total)`);
      } else {
        const mode = res.dryRun ? 'dry run (pass --apply to write)' : 'applied';
        writeLine(io, `${target.displayPath}: ${res.removedCount} of ${res.beforeCount} entries pruned (${mode})`);
        for (const entry of res.removed) writeLine(io, `  - ${entry.raw.trim()}`);
      }
      return EXIT.OK;
    }
    default:
      throw new CliError('memory requires an action: list | add <fact> | prune | path');
  }
}

async function toolsCommand(opts, io) {
  const [{ createToolRegistry }, { createBuiltinTools }] = await Promise.all([
    import('../tools/registry.mjs'),
    import('../tools/builtin.mjs'),
  ]);
  const registry = createToolRegistry(createBuiltinTools());
  const rows = registry.tools().map((t) => ({ name: t.name, tier: t.tier, description: t.description }));
  if (opts.json) writeLine(io, JSON.stringify(rows));
  else for (const r of rows) writeLine(io, `${r.name}\t${r.tier}\t${r.description}`);
  return EXIT.OK;
}

async function completionCommand(opts, io) {
  const shell = opts._[1];
  const { COMPLETION_SHELLS, generateCompletion } = await import('./completion.mjs');
  if (!shell || !COMPLETION_SHELLS.has(shell)) {
    throw new CliError(`completion requires a shell: ${[...COMPLETION_SHELLS].join(' | ')}`);
  }
  io.stdout.write(
    generateCompletion(shell, {
      commands: CLI_COMMANDS,
      options: CLI_OPTIONS,
      configKeys: [...USER_CONFIG_KEYS],
    }),
  );
  return EXIT.OK;
}

const CHAT_HELP = `chat commands: /help  /attach <file>  /remember [-g] <fact>  /memory  /todos [clear]  /land [bookmark] [--remote <r>] [-m <msg>] [--dry-run]  /commands  /mcp  /session  /exit  /quit`;

function isChatExit(line) {
  const cmd = line.trim().toLowerCase();
  return cmd === '/exit' || cmd === '/quit' || cmd === '/q';
}

async function chatCommand(opts, io) {
  const continuation = await resolveSessionContinuation(opts, io);
  const [{ createInterface }, { createRuntime }, { boundEvent }, { validateReplay }, { formatTodoLines, formatTodoSummary, latestTodos, summarizeTodos }] = await Promise.all([
    import('node:readline/promises'),
    import('../runtime/wire.mjs'),
    import('../session/log.mjs'),
    import('../session/derive.mjs'),
    import('../session/todos.mjs'),
  ]);
  const rl = createInterface({ input: io.stdin, output: io.stderr });
  const proc = io.process ?? process;
  let activeController = null;
  let runtime;
  let pendingImages = [];
  try {
    const { options } = buildRuntimeOptions(
      { ...opts, 'no-seal': true },
      {
        io,
        continuation,
        provider: opts.provider ?? resolveDefaultProvider({ configPath: opts.config }) ?? 'mock',
      },
    );
    options.seal = false;
    pendingImages = loadCliImages(opts);
    options.approvalPrompt = makeApprovalPrompt({
      yes: opts.yes ?? false,
      autoWrite: opts['auto-write'] ?? false,
      autoExec: opts['auto-exec'] ?? false,
      permissionMode: options.permissionMode,
      io,
      rl,
      getSignal: () => activeController?.signal,
    });
    runtime = createRuntime(options);
  } catch (err) {
    rl.close();
    throw err;
  }
  const json = Boolean(opts.json);
  runtime.session.subscribe((event) => {
    if (event.type === 'verify/result' && event.data.skipped) io.stderr.write(`note: ${event.data.error?.message}\n`);
  });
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
  const onSigint = () => {
    if (activeController) {
      activeController.abort();
    } else {
      rl.close();
    }
  };
  rl.on('SIGINT', onSigint);
  proc.on?.('SIGINT', onSigint);
  try {
    prompt();
    for await (const line of rl) {
      const text = String(line ?? '').trim();
      if (!text && pendingImages.length === 0) {
        prompt();
        continue;
      }
      if (isChatExit(text)) break;
      if (text === '/attach' || text.startsWith('/attach ')) {
        const imagePath = text.slice('/attach'.length).trim();
        if (!imagePath) {
          io.stderr.write('error: /attach requires a file path\n');
        } else {
          try {
            const [attachment] = loadImageAttachments([imagePath]);
            if (pendingImages.length >= 4) throw new AttachmentError('IMAGE_LIMIT', 'at most 4 images per turn');
            pendingImages.push(attachment);
            if (!json) io.stderr.write(`attached ${formatAttachmentLabel(attachment)}\n`);
          } catch (err) {
            io.stderr.write(`error: ${err.message}\n`);
          }
        }
        prompt();
        continue;
      }
      const loneImage = text ? tryLoadLoneImagePath(text) : null;
      if (loneImage) {
        if (pendingImages.length >= 4) {
          io.stderr.write('error: at most 4 images per turn\n');
        } else {
          pendingImages.push(loneImage);
          if (!json) io.stderr.write(`attached ${formatAttachmentLabel(loneImage)}\n`);
        }
        prompt();
        continue;
      }
      if (text === '/help') {
        if (!json) io.stderr.write(`${CHAT_HELP}\n`);
        prompt();
        continue;
      }
      if (text === '/remember' || text.startsWith('/remember ')) {
        let rest = text.slice('/remember'.length).trim();
        let global = false;
        if (rest === '-g' || rest === '--global') {
          global = true;
          rest = '';
        } else if (rest.startsWith('-g ')) {
          global = true;
          rest = rest.slice(3).trim();
        } else if (rest.startsWith('--global ')) {
          global = true;
          rest = rest.slice(9).trim();
        }
        if (!rest) {
          io.stderr.write('error: /remember requires a fact (usage: /remember [-g|--global] <fact>)\n');
        } else {
          try {
            const target = resolveWritableMemoryTarget(runtime.config, { global });
            const res = appendMemoryFact(target.path, rest, {
              isProject: target.isProject,
              workspaceRoot: runtime.config.workspaceRoot,
              redactor: runtime.config.redactor,
            });
            if (json) writeLine(io, JSON.stringify({ type: 'memory', scope: target.scope, displayPath: target.displayPath, ...res }));
            else writeLine(io, `remembered (${target.scope}: ${target.displayPath}): ${res.line}`);
          } catch (err) {
            io.stderr.write(`error: ${err.message}\n`);
          }
        }
        prompt();
        continue;
      }
      if (text === '/memory') {
        const sources = listMemorySources(runtime.config);
        if (json) {
          writeLine(io, JSON.stringify({ type: 'memory', disabled: runtime.config.memory === null, sources }));
        } else if (runtime.config.memory === null) {
          writeLine(io, 'memory: disabled');
        } else {
          for (const s of sources) {
            writeLine(io, `[${s.scope}] ${s.displayPath} (${s.bytes}/${s.maxBytes} bytes)`);
            if (!s.exists || s.entries.length === 0) writeLine(io, '  (empty)');
            else for (const e of s.entries) writeLine(io, `  ${e.index}. ${e.date ? `[${e.date}] ` : ''}${e.text}`);
          }
        }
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
      if (text === '/todos' || text === '/todos clear') {
        if (text === '/todos clear') {
          const counts = summarizeTodos([]);
          runtime.session.append('todo/update', { toolCallId: null, todos: [], counts, source: 'user' });
          if (json) writeLine(io, JSON.stringify({ type: 'todos', counts, todos: [] }));
          else writeLine(io, 'todos cleared');
        } else {
          const todos = latestTodos(runtime.session.events);
          const counts = summarizeTodos(todos);
          if (json) {
            writeLine(io, JSON.stringify({ type: 'todos', counts, todos }));
          } else if (todos.length === 0) {
            writeLine(io, 'todos: empty');
          } else {
            writeLine(io, formatTodoSummary(counts));
            for (const row of formatTodoLines(todos)) writeLine(io, `  ${row}`);
          }
        }
        prompt();
        continue;
      }
      if (text === '/land' || text.startsWith('/land ')) {
        const { runLand } = await import('./land.mjs');
        const rawLandArgs = text.slice('/land'.length).trim();
        const confirmLand = async (req) => {
          if (!io.stdin?.isTTY) return 'deny';
          const signal = activeController?.signal;
          if (signal?.aborted) return 'deny';
          for (const item of approvalPreview(req, { maxLines: 6 })) {
            const prefix = item.kind === 'add' ? '+' : item.kind === 'del' ? '-' : item.kind === 'cmd' ? '$' : ' ';
            io.stderr?.write?.(`  ${prefix} ${item.text}\n`);
          }
          const target = `REMOTE PUSH: ${(req.argv ?? [req.tool]).join(' ')}`;
          try {
            const answer = (
              await rl.question(`Approve ${target}? [y]once [n]o: `, signal ? { signal } : undefined)
            ).trim().toLowerCase();
            return answer === 'y' || answer === 'yes' ? 'allow_once' : 'deny';
          } catch {
            return 'deny';
          }
        };
        const res = await runLand({
          runtime,
          rawArgs: rawLandArgs,
          confirm: confirmLand,
          emit: (kind, msg) => {
            if (json) {
              writeLine(io, JSON.stringify({ type: 'land', level: kind, message: msg }));
            } else if (kind === 'error') {
              io.stderr.write(`error: ${msg}\n`);
            } else {
              writeLine(io, msg);
            }
          },
        });
        if (!res.ok) lastOk = false;
        prompt();
        continue;
      }
      if (text === '/commands') {
        const cmds = runtime.reloadCommands ? runtime.reloadCommands() : (runtime.customCommands ?? []);
        runtime.customCommands = cmds;
        if (json) {
          writeLine(
            io,
            JSON.stringify({
              type: 'commands',
              commands: cmds.map((c) => ({
                name: c.name,
                source: c.source,
                description: c.description,
                argumentHint: c.argumentHint,
                relPath: c.relPath,
              })),
            }),
          );
        } else if (cmds.length === 0) {
          writeLine(io, 'no custom commands found (add .jjh/commands/*.md or ~/.jjh/commands/*.md)');
        } else {
          for (const c of cmds) {
            const hint = c.argumentHint ? ` ${c.argumentHint}` : '';
            writeLine(io, `${c.name}${hint}  [${c.source}]  ${c.description}`);
          }
        }
        prompt();
        continue;
      }
      if (text === '/mcp') {
        if (!runtime.mcp) {
          if (json) writeLine(io, JSON.stringify({ type: 'mcp', servers: [] }));
          else writeLine(io, 'mcp: no servers configured');
        } else {
          try {
            const servers = await runtime.mcp.inspect();
            if (json) {
              writeLine(io, JSON.stringify({ type: 'mcp', servers }));
            } else if (servers.length === 0) {
              writeLine(io, 'mcp: no enabled servers');
            } else {
              for (const server of servers) {
                if (server.ok) {
                  const list = server.tools.length ? server.tools.join(', ') : '(no tools)';
                  writeLine(io, `mcp ${server.name}: ${server.tools.length} tool${server.tools.length === 1 ? '' : 's'} · ${list}`);
                } else {
                  io.stderr.write(`mcp ${server.name}: ${server.error}\n`);
                }
              }
            }
          } catch (err) {
            if (json) writeLine(io, JSON.stringify({ type: 'error', code: err.code ?? 'MCP_ERROR', message: redactText(opts, err.message) }));
            else io.stderr.write(`error: ${redactText(opts, err.message)}\n`);
          }
        }
        prompt();
        continue;
      }
      try {
        let turnText = text;
        if (text.startsWith('/')) {
          const { resolveCustomCommand } = await import('../runtime/commands.mjs');
          const cmds = runtime.reloadCommands ? runtime.reloadCommands() : (runtime.customCommands ?? []);
          runtime.customCommands = cmds;
          const matched = resolveCustomCommand(text, cmds);
          if (matched) {
            turnText = matched.prompt;
            if (!json) io.stderr.write(`command ${matched.command.name} (${matched.command.source}: ${matched.command.relPath})\n`);
          }
        }
        activeController = new AbortController();
        let result;
        try {
          const attachments = pendingImages;
          pendingImages = [];
          result = await runtime.run({ text: turnText, attachments, seal: false, signal: activeController.signal });
        } finally {
          activeController = null;
        }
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
          else if (ABORT_STOP_REASONS.has(result.stopReason)) io.stderr.write('aborted\n');
        }
      } catch (err) {
        lastOk = false;
        if (json) writeLine(io, JSON.stringify({ type: 'error', code: err.code ?? 'RUNTIME_ERROR', message: redactText(opts, err.message) }));
        else io.stderr.write(`error: ${redactText(opts, err.message)}\n`);
      }
      prompt();
    }
  } finally {
    rl.removeListener?.('SIGINT', onSigint);
    proc.removeListener?.('SIGINT', onSigint);
    rl.close();
    try {
      if (!opts['no-seal']) runtime.session.seal();
    } finally {
      await runtime.close?.();
    }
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

async function tuiCommand(opts, io, extra = {}) {
  if (!io.stdin?.isTTY || !io.stdout?.isTTY) {
    throw new CliError('tui needs an interactive terminal (stdin and stdout TTYs); pass -p/--print for headless runs or use jjh chat for pipes');
  }
  const continuation = await resolveSessionContinuation(opts, io);
  const { options } = buildRuntimeOptions(
    { ...opts, 'no-seal': true },
    {
      io,
      continuation,
      initialPrompt: extra.initialPrompt,
      provider: opts.provider ?? resolveDefaultProvider({ configPath: opts.config }) ?? 'mock',
    },
  );
  options.seal = false;
  options.initialAttachments = loadCliImages(opts);
  const { runTui } = await import('./tui.mjs');
  return await runTui({ options, opts, io });
}

async function smokeCommand(opts, io) {
  const provider = opts.provider ?? 'openai';
  if (!LIVE_SMOKE_PROVIDERS.has(provider)) {
    throw new CliError(`smoke requires --provider openai|anthropic|venice; got ${provider}`);
  }
  const cfg = Config.load({
    configPath: opts.config,
    workspaceRoot: opts.workspace,
    provider,
    apiKey: typeof opts['api-key'] === 'string' ? opts['api-key'] : undefined,
    baseUrl: opts['base-url'],
    headroomUrl: opts['headroom-url'],
    model: opts.model,
  });
  if (!cfg.apiKey) {
    const names =
      provider === 'anthropic'
        ? 'ANTHROPIC_API_KEY or JJH_API_KEY'
        : provider === 'venice'
          ? 'VENICE_API_KEY or JJH_API_KEY'
          : 'OPENAI_API_KEY or JJH_API_KEY';
    throw new CliError(`live smoke requires ${names}`);
  }
  const nonce = `SMOKE-${randomUUID().slice(0, 8)}`;
  const prompt = `Return exactly this token and nothing else: ${nonce}`;
  const merged = { ...opts, _: ['smoke', prompt], provider, prompt, json: true, yes: true };
  const before = [];
  const captureIo = {
    ...io,
    stdout: { write: (line) => before.push(line) },
  };
  const { exitCode, result, runtime } = await runCommand(merged, captureIo, { provider, prompt });
  const records = before.map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  const final = records.find((r) => r.type === 'final');
  const streamError = records.find((r) => r.type === 'error');
  const error = result?.error ?? (streamError ? { code: streamError.code, message: streamError.message } : null);
  const expected = final?.text?.trim() === nonce;
  const ok = exitCode === EXIT.OK && expected;
  const sessionPath = final?.sessionPath ?? runtime?.session?.path ?? null;
  if (opts.json) {
    writeLine(io, JSON.stringify({
      type: 'smoke',
      ok,
      nonce,
      got: final?.text ?? '',
      provider,
      sessionPath,
      error: error ? { code: error.code, message: redactText(opts, error.message) } : null,
    }));
  } else if (ok) {
    writeLine(io, `smoke OK (${nonce})`);
  } else if (error) {
    writeLine(io, `smoke FAILED (${error.code}: ${redactText(opts, error.message)})`);
  } else {
    writeLine(io, `smoke FAILED (got ${JSON.stringify(final?.text)})`);
  }
  if (!ok && sessionPath && !opts.json) io.stderr.write(`session: ${sessionPath}\n`);
  return ok ? EXIT.OK : EXIT.RUN_ERROR;
}

export async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr, stdin: process.stdin }) {
  const opts = parseArgs(argv);
  const first = opts._[0];
  try {
    assertKnownOptions(opts);
    if (opts.help === true) {
      if (first) {
        writeLine(io, formatCommandHelp(first));
      } else {
        writeLine(io, formatHelp({ all: Boolean(opts.all) }));
      }
      return EXIT.OK;
    }
    if (opts.version === true && !first) {
      assertCommandOptions('version', opts);
      writeLine(io, `jjh ${JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version}`);
      return EXIT.OK;
    }

    let command;
    let implicit = false;
    let implicitPrompt;
    const isInteractiveTty = Boolean(io.stdin?.isTTY && io.stdout?.isTTY);

    if (first && KNOWN_COMMANDS.has(first)) {
      command = first;
      if (opts.print && command !== 'run') {
        throw new CliError(`--print (-p) cannot be combined with subcommand ${command}`);
      }
    } else if (opts.print) {
      command = 'run';
      implicit = true;
      implicitPrompt = opts._.join(' ') || undefined;
    } else if (!first) {
      if (opts.continue || opts.resume || isInteractiveTty) {
        command = 'tui';
        implicit = true;
      } else {
        if (opts.all) {
          throw new CliError('--all can only be used with -h/--help or "jjh help"');
        }
        command = 'help';
      }
    } else if (isInteractiveTty) {
      command = 'tui';
      implicit = true;
      implicitPrompt = opts._.join(' ');
    } else {
      throw new CliError(`unknown command: ${first} (pass -p/--print to run a prompt headlessly, or see jjh --help)`);
    }

    assertCommandOptions(command, opts);

    if (command === 'run' || command === 'chat' || command === 'tui') {
      assertNoStrayFlags(opts, implicit ? 0 : 1);
      if (command === 'tui' && !isInteractiveTty) {
        throw new CliError('tui needs an interactive terminal (stdin and stdout TTYs); pass -p/--print for headless runs or use jjh chat for pipes');
      }
      assertProvider(opts);
    }
    if (TURN_COMMANDS.includes(command)) {
      const { requestProjectTrust } = await import('./project-trust.mjs');
      const trust = await requestProjectTrust(opts, io);
      if (trust.aborted) return EXIT.ABORTED;
      opts.approvedProjectFiles = trust.approved;
    }
    switch (command) {
      case 'version':
        writeLine(io, `jjh ${JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version}`);
        return EXIT.OK;
      case 'help':
      case undefined: {
        const topic = first === 'help' ? opts._[1] : undefined;
        writeLine(io, topic ? formatCommandHelp(topic) : formatHelp({ all: Boolean(opts.all) }));
        return EXIT.OK;
      }
      case 'run': {
        const res = await runCommand(opts, io, {
          provider: resolveProvider(opts) ?? 'mock',
          prompt: implicit ? (implicitPrompt ?? opts.prompt) : undefined,
          readStdin: Boolean(opts.print),
        });
        return res.exitCode;
      }
      case 'chat':
        return await chatCommand(opts, io);
      case 'tui': {
        const initialPrompt = implicit
          ? (implicitPrompt ?? opts.prompt)
          : (opts._.slice(1).join(' ') || opts.prompt);
        return await tuiCommand(opts, io, { initialPrompt });
      }
      case 'replay':
        return (await replayCommand(opts, io)).exitCode;
      case 'validate':
        return await validateCommand(opts, io);
      case 'scrub':
        return await scrubCommand(opts, io);
      case 'tools':
        return await toolsCommand(opts, io);
      case 'sessions':
        return await sessionsCommand(opts, io);
      case 'doctor':
        return await doctorCommand(opts, io);
      case 'smoke':
        return await smokeCommand(opts, io);
      case 'config':
        return configCommand(opts, io);
      case 'memory':
        return memoryCommand(opts, io);
      case 'theme': {
        const { themeCommand } = await import('./ui/commands.mjs');
        return themeCommand({ opts, io, ui: readUiEnv(io.env), configPath: resolveConfigPath({ configPath: opts.config, env: io.env }) });
      }
      case 'demo': {
        const { demoCommand } = await import('./ui/commands.mjs');
        return demoCommand({ opts, io, ui: readUiEnv(io.env), configPath: resolveConfigPath({ configPath: opts.config, env: io.env }) });
      }
      case 'completion':
        return await completionCommand(opts, io);
      default:
        throw new CliError(`unknown command: ${command}`);
    }
  } catch (err) {
    // Gateway misconfiguration is a usage error (exit 2), not a run error.
    const USAGE_CODES = new Set([
      'CLI_USAGE',
      'API_KEY_REQUIRED',
      'MODEL_REQUIRED',
      'JJ_BIN_NOT_FOUND',
      'RISK_REQUIRED',
      'RISK_INVALID',
      'SKILL_POLICY_INVALID',
      'SKILL_POLICY_INCOMPLETE',
    ]);
    const exit =
      err instanceof CliError ||
      err instanceof ConfigError ||
      err instanceof MemoryError ||
      USAGE_CODES.has(err?.code)
        ? (err.exit ?? EXIT.USAGE)
        : EXIT.RUN_ERROR;
    const jsonErr = Boolean(opts.json) || opts['output-format'] === 'json' || opts['output-format'] === 'stream-json';
    if (jsonErr) {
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
