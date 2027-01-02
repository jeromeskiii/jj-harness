// D2 Config/Secrets seam. Nothing else in src/ reads process.env.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { RetentionPolicyError, resolveRetentionPolicy } from '../session/retention.mjs';
import { emptyUserHooks, mergeUserHooks, validateUserHooks } from './user-hooks.mjs';
import { compilerDigest, contentDigest, inspectProjectFiles, isInsideDir, readNpmSettings } from './project-trust.mjs';
import { parseMaxCostUsd, resolveModelPricing, validateModelPricing } from './cost.mjs';
import { DEFAULT_SEATBELT_BIN } from './sandbox-seatbelt.mjs';

export const SECRET_PATTERNS = [
  // PEM private keys: whole block first, then an unterminated header (e.g. cut off by output truncation).
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g, '[REDACTED:private-key]'],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*$/g, '[REDACTED:private-key]'],
  // Covers sk-ant-api03-... (Anthropic) via the hyphen/underscore character class.
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{8,}/g, '[REDACTED:sk-key]'],
  // Stripe-style sk_/pk_/rk_ keys and hyphenated pk-/rk- keys (e.g. Langfuse pk-lf-...).
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/g, '[REDACTED:api-key]'],
  [/\b(?:pk|rk)-[A-Za-z0-9_-]{16,}/g, '[REDACTED:api-key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}/g, '[REDACTED:github-token]'],
  // Venice keys: VENICE_INFERENCE_KEY_<42> / VENICE_ADMIN_KEY_<42>, older hyphenated prefixes, and bare 42-char keys are not matched (too short to be safe).
  [/\bVENICE[_-](?:INFERENCE|ADMIN)[_-]KEY[_-][A-Za-z0-9_-]{8,}/g, '[REDACTED:venice-key]'],
  [/\bAKIA[0-9A-Z]{16}/g, '[REDACTED:aws-key]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED:jwt]'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED:email]'],
];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function createRedactor({ secrets = [] } = {}) {
  const known = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 6))].sort(
    (a, b) => b.length - a.length,
  );
  const redactString = (text) => {
    if (typeof text !== 'string') return text;
    let out = text;
    for (const secret of known) {
      if (out.includes(secret)) out = out.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED:secret]');
    }
    for (const [pattern, replacement] of SECRET_PATTERNS) {
      out = out.replace(pattern, replacement);
    }
    return out;
  };
  const redact = (value) => {
    if (typeof value === 'string') return redactString(value);
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = redact(v);
      return out;
    }
    return value;
  };
  return { redactString, redact, secrets: known };
}

const DEFAULT_ALLOWLIST = ['jj', 'git', 'node', 'rg', 'ls', 'cat', 'blood', 'blood-dev'];

function parseRtkMode(raw) {
  if (raw === undefined || raw === null || raw === '') return 'auto';
  const s = String(raw).trim().toLowerCase();
  if (s === '0' || s === 'false' || s === 'off') return 'off';
  if (s === '1' || s === 'true' || s === 'on') return 'on';
  if (s === 'auto') return 'auto';
  throw Object.assign(new Error(`JJH_RTK/--rtk must be auto|on|off, got "${raw}"`), { code: 'INVALID_RTK_MODE', exit: 2 });
}

// Policy overrides arrive as JSON in the env so hosted deployments can set windows without code changes.
function parseRetentionEnv(raw) {
  if (raw === undefined || raw === '') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new RetentionPolicyError('JJH_RETENTION_POLICY must be a JSON object');
  }
}

export class JjBinError extends Error {
  constructor(source, path) {
    super(`${source} points at ${path}, which does not exist (fix the path, or unset it to use jj from PATH)`);
    this.name = 'JjBinError';
    this.code = 'JJ_BIN_NOT_FOUND';
    this.exit = 2;
  }
}

// An explicit --jj-bin / JJH_JJ_BIN that cannot be found fails loudly: silently running a different
// `jj` than the one requested would mutate repositories with an unintended binary.
// A bare name (no path separator) is looked up on PATH at exec time, so it is accepted as given.
// `lenient` (doctor, session commands) returns the candidate unchecked so the caller can report on it.
function resolveJjBin(env, explicit, { lenient = false } = {}) {
  const sources = [
    ['--jj-bin', explicit],
    ['JJH_JJ_BIN', env.JJH_JJ_BIN],
  ];
  for (const [source, candidate] of sources) {
    if (!candidate) continue;
    if (lenient || !/[\\/]/.test(candidate) || existsSync(candidate)) return candidate;
    throw new JjBinError(source, candidate);
  }
  return 'jj';
}

export class ConfigError extends Error {
  constructor(message, code = 'CONFIG_INVALID') {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
    this.exit = 2;
  }
}

export const USER_CONFIG_PROVIDERS = new Set(['mock', 'replay', 'openai', 'anthropic', 'venice']);
export const PERMISSION_MODES = new Set(['default', 'acceptEdits', 'plan', 'bypass']);
export const OUTPUT_FORMATS = new Set(['text', 'json', 'stream-json']);
const SANDBOXES = new Set(['local', 'seatbelt', 'docker']);
const RTK_MODES = new Set(['auto', 'on', 'off']);

export const USER_CONFIG_KEYS = new Set([
  'provider',
  'model',
  'baseUrl',
  'headroomUrl',
  'sandbox',
  'permissionMode',
  'outputFormat',
  'sessionDir',
  'rtk',
  'maxCostUsd',
  'modelPricing',
  'fallbackModels',
  'mcpServers',
  'hooks',
]);

const SECRET_CONFIG_KEYS = new Set(['apiKey', 'api-key', 'api_key', 'token', 'secret']);

// Validates a `mcpServers` map (global config or workspace .jjh/mcp.json). accepts a JSON string
// so `jjh config set mcpServers '<json>'` works while config files carry plain JSON objects.
export function validateMcpServers(value) {
  let parsed = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch (err) {
      throw new ConfigError(`mcpServers must be a JSON object: ${err.message}`);
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigError('mcpServers must be an object mapping server names to { command, args?, env?, cwd? }');
  }
  const out = {};
  for (const [name, raw] of Object.entries(parsed)) {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
      throw new ConfigError(`mcpServers name "${name}" may only contain letters, numbers, _ . -`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ConfigError(`mcpServers.${name} must be an object with a command`);
    }
    if (raw.disabled === true) {
      out[name] = { ...raw, disabled: true };
      continue;
    }
    if (typeof raw.command !== 'string' || !raw.command.trim()) {
      throw new ConfigError(`mcpServers.${name}.command must be a non-empty string`);
    }
    if (raw.args !== undefined && (!Array.isArray(raw.args) || !raw.args.every((a) => typeof a === 'string'))) {
      throw new ConfigError(`mcpServers.${name}.args must be an array of strings`);
    }
    if (
      raw.env !== undefined &&
      (typeof raw.env !== 'object' || raw.env === null || Array.isArray(raw.env) || !Object.values(raw.env).every((v) => typeof v === 'string'))
    ) {
      throw new ConfigError(`mcpServers.${name}.env must be an object of string values`);
    }
    if (raw.cwd !== undefined && typeof raw.cwd !== 'string') {
      throw new ConfigError(`mcpServers.${name}.cwd must be a string`);
    }
    if (raw.timeoutMs !== undefined && (!Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0)) {
      throw new ConfigError(`mcpServers.${name}.timeoutMs must be a positive number`);
    }
    out[name] = {
      command: raw.command.trim(),
      ...(raw.args ? { args: [...raw.args] } : {}),
      ...(raw.env ? { env: { ...raw.env } } : {}),
      ...(raw.cwd ? { cwd: raw.cwd } : {}),
      ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs } : {}),
    };
  }
  return out;
}

// Project-local config. Only content that passed the trust check reaches these parsers.
function parseProjectFile(file, label) {
  let parsed;
  try {
    parsed = JSON.parse(file.raw);
  } catch (err) {
    throw new ConfigError(`invalid ${label} config JSON at ${file.path}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigError(`${label} config at ${file.path} must be a JSON object`);
  }
  return parsed;
}

// Project-local MCP servers from `<workspace>/.jjh/mcp.json` (Claude-style `{ mcpServers: {...} }`).
export function parseWorkspaceMcpServers(file) {
  if (!file) return {};
  const parsed = parseProjectFile(file, 'MCP');
  return validateMcpServers(parsed.mcpServers ?? parsed);
}

// Project-local lifecycle hooks from `<workspace>/.jjh/hooks.json`.
export function parseWorkspaceHooks(file) {
  if (!file) return emptyUserHooks();
  const parsed = parseProjectFile(file, 'hooks');
  return validateUserHooks(parsed.hooks ?? parsed, (msg) => new ConfigError(msg));
}

function resolveHooksEnabled(hooksEnabled, env) {
  const raw = hooksEnabled ?? env.JJH_HOOKS;
  return !(raw === false || /^(off|0|false|no)$/i.test(String(raw ?? '')));
}

// Approvals live beside the user config. A custom config path inside the workspace gets no store:
// the repository could ship a trust.json there and approve itself.
export function resolveTrustStorePath({ workspaceRoot = process.cwd(), configPath, env } = {}) {
  const path = resolveConfigPath({ configPath, env });
  if (!path) return null;
  const dir = dirname(resolve(path));
  const custom = configPath !== undefined || (env ?? process.env).JJH_CONFIG !== undefined;
  return custom && isInsideDir(dir, workspaceRoot) ? null : join(dir, 'trust.json');
}

function resolveAutoVerify(autoVerify, env) {
  const raw = autoVerify ?? env.JJH_AUTO_VERIFY;
  return !(raw === false || /^(off|0|false|no)$/i.test(String(raw ?? '')));
}

function readScripts(workspaceRoot) {
  try {
    const { scripts } = JSON.parse(readFileSync(join(workspaceRoot, 'package.json'), 'utf8'));
    return scripts && typeof scripts === 'object' ? scripts : {};
  } catch {
    // A missing or broken package.json yields no scripts, which never matches an approval.
    return {};
  }
}

// Everything in the repository that decides what the detected check command executes. `npm run`
// also runs pre/post scripts, and `.npmrc` can replace the shell that runs them. Returns null when
// that cannot be determined, and then the check must not run.
function describeVerifyCommand(workspaceRoot, argv) {
  if (argv[1] !== 'run') {
    const compiler = compilerDigest(workspaceRoot);
    return compiler && JSON.stringify({ argv, compiler });
  }
  const scripts = readScripts(workspaceRoot);
  const name = argv.at(-1);
  return JSON.stringify({
    argv,
    scripts: [`pre${name}`, name, `post${name}`].filter((key) => key in scripts).map((key) => [key, scripts[key]]),
    npmrc: readNpmSettings(workspaceRoot),
  });
}

// What later runs are compared with. It holds digests, so `.npmrc` tokens stay out of the config.
// Each digest includes the file's name: npm ignores some of the parent files listed, so the same text
// copied into the package's own file could start a program that did not run before.
function createVerifyApproval(raw) {
  const { npmrc = [], ...command } = JSON.parse(raw);
  return {
    argv: command.argv,
    command: contentDigest(JSON.stringify(command)),
    npmrc: npmrc.map(([name, text]) => contentDigest(`${name}\0${text}`)),
  };
}

// The approved command can be edited after approval (including by the model), so re-read it. An
// approved `.npmrc` may be missing: it is often untracked, so subagent checkouts lack it, and
// without it npm only falls back to other approved settings or its defaults.
export function verifyCommandUnchanged({ workspaceRoot, verifyApproval }) {
  if (!verifyApproval) return true;
  const raw = describeVerifyCommand(workspaceRoot, verifyApproval.argv);
  if (!raw) return false;
  const now = createVerifyApproval(raw);
  return now.command === verifyApproval.command && now.npmrc.every((digest) => verifyApproval.npmrc.includes(digest));
}

// True when a command given by the model runs the approved check under another spelling.
export function runsApprovedCheck(argv, approval) {
  if (!approval) return false;
  return approval.argv[1] === 'run'
    ? /(?:^|[\\/])npm(?:\.cmd)?$/.test(argv[0]) && argv.includes(approval.argv.at(-1))
    : argv.some((arg) => /(?:typescript[\\/]bin|\.bin)[\\/]tsc(?:\.cmd)?$/.test(arg));
}

function detectedVerifyItem(workspaceRoot) {
  const argv = detectVerifyArgv(workspaceRoot);
  const raw = argv && describeVerifyCommand(workspaceRoot, argv);
  if (!raw) return [];
  return [
    {
      name: 'verify',
      label: 'automatic check after edits',
      path: join(workspaceRoot, argv[1] === 'run' ? 'package.json' : argv[1]),
      raw,
    },
  ];
}

export function inspectProjectTrust({
  workspaceRoot = process.cwd(),
  configPath,
  env,
  trustProject,
  approvedProjectFiles,
  hooksEnabled,
  verifyArgv,
  autoVerify,
} = {}) {
  // An explicit verify command is the user's own, so only a detected one needs approval.
  const detect = !verifyArgv && resolveAutoVerify(autoVerify, env ?? process.env);
  return inspectProjectFiles({
    extra: detect ? detectedVerifyItem(workspaceRoot) : [],
    workspaceRoot,
    storePath: resolveTrustStorePath({ workspaceRoot, configPath, env }),
    trustAll: trustProject === true,
    approved: approvedProjectFiles,
    ignore: resolveHooksEnabled(hooksEnabled, env ?? process.env) ? [] : ['hooks.json'],
  });
}

// Fallback model chain: comma-separated string (config/env) or an array of model ids (CLI/config).
export function validateFallbackModels(value, makeError = (msg) => new ConfigError(msg)) {
  let entries;
  if (typeof value === 'string') entries = value.split(',');
  else if (Array.isArray(value)) entries = value.flatMap((v) => (typeof v === 'string' ? v.split(',') : [v]));
  else throw makeError('fallbackModels must be a comma-separated string or an array of model ids');
  const out = [];
  for (const raw of entries) {
    if (typeof raw !== 'string') throw makeError('fallbackModels entries must be non-empty strings');
    const id = raw.trim();
    if (!id) continue;
    if (!out.includes(id)) out.push(id);
  }
  if (out.length === 0) throw makeError('fallbackModels requires at least one non-empty model id');
  return out;
}

export function validateUserConfigEntry(key, value) {
  if (SECRET_CONFIG_KEYS.has(key)) {
    throw new ConfigError(
      `${key} cannot be stored in config.json; use environment variables (VENICE_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, or JJH_API_KEY)`,
    );
  }
  if (!USER_CONFIG_KEYS.has(key)) {
    throw new ConfigError(`unknown config key "${key}" (allowed: ${[...USER_CONFIG_KEYS].join(', ')})`);
  }
  if (key === 'mcpServers') return validateMcpServers(value);
  if (key === 'hooks') return validateUserHooks(value, (msg) => new ConfigError(msg));
  if (key === 'modelPricing') return validateModelPricing(value, (msg) => new ConfigError(msg));
  if (key === 'fallbackModels') return validateFallbackModels(value, (msg) => new ConfigError(msg));
  if (key === 'maxCostUsd') {
    const parsed = parseMaxCostUsd(value, (msg) => new ConfigError(msg));
    if (parsed === null) throw new ConfigError('config key "maxCostUsd" must be a positive USD number');
    return parsed;
  }
  if (typeof value !== 'string' || !value.trim()) {
    throw new ConfigError(`config key "${key}" must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (key === 'provider' && !USER_CONFIG_PROVIDERS.has(trimmed)) {
    throw new ConfigError(`config provider must be one of: ${[...USER_CONFIG_PROVIDERS].join(', ')}`);
  }
  if (key === 'permissionMode' && !PERMISSION_MODES.has(trimmed)) {
    throw new ConfigError(`config permissionMode must be one of: ${[...PERMISSION_MODES].join(', ')}`);
  }
  if (key === 'outputFormat' && !OUTPUT_FORMATS.has(trimmed)) {
    throw new ConfigError(`config outputFormat must be one of: ${[...OUTPUT_FORMATS].join(', ')}`);
  }
  if (key === 'sandbox' && !SANDBOXES.has(trimmed)) {
    throw new ConfigError(`config sandbox must be one of: ${[...SANDBOXES].join(', ')}`);
  }
  if (key === 'rtk' && !RTK_MODES.has(trimmed)) {
    throw new ConfigError(`config rtk must be one of: ${[...RTK_MODES].join(', ')}`);
  }
  return trimmed;
}

export function resolveConfigPath({ configPath, env } = {}) {
  if (configPath !== undefined) {
    if (configPath === null || /^(none|off)$/i.test(String(configPath).trim()) || String(configPath).trim() === '') {
      return null;
    }
    return String(configPath);
  }
  const effectiveEnv = env ?? process.env;
  if (effectiveEnv.JJH_CONFIG !== undefined) {
    const raw = String(effectiveEnv.JJH_CONFIG).trim();
    if (!raw || /^(none|off)$/i.test(raw)) return null;
    return raw;
  }
  if (env !== undefined) {
    return effectiveEnv.HOME ? join(effectiveEnv.HOME, '.jjh', 'config.json') : null;
  }
  return join(homedir(), '.jjh', 'config.json');
}

export function loadUserConfig({ configPath, env } = {}) {
  const path = resolveConfigPath({ configPath, env });
  if (!path || !existsSync(path)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new ConfigError(`invalid config JSON at ${path}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigError(`config at ${path} must be a JSON object`);
  }
  const out = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value === undefined || value === null) continue;
    out[key] = validateUserConfigEntry(key, value);
  }
  return out;
}

export function saveUserConfig(updates, { configPath, env } = {}) {
  const path = resolveConfigPath({ configPath, env });
  if (!path) throw new ConfigError('config file is disabled (--config none or empty JJH_CONFIG)');
  const current = loadUserConfig({ configPath: path, env });
  const next = { ...current };
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined || value === null) {
      if (!USER_CONFIG_KEYS.has(key)) {
        throw new ConfigError(`unknown config key "${key}" (allowed: ${[...USER_CONFIG_KEYS].join(', ')})`);
      }
      delete next[key];
    } else {
      next[key] = validateUserConfigEntry(key, value);
    }
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return { path, config: next };
}

export function resolveDefaultProvider({ configPath, env } = {}) {
  const effectiveEnv = env ?? process.env;
  const fromEnv = effectiveEnv.JJH_PROVIDER?.trim();
  if (fromEnv) return fromEnv;
  const userConfig = loadUserConfig({ configPath, env });
  return userConfig.provider ?? null;
}

// Auto-detect a fast static check so edits feed diagnostics back to the model without
// --verify-argv wiring. Conservative on purpose: only explicit `typecheck`/`check` npm scripts,
// or a local TypeScript install with tsconfig.json — never `test` (slow/hanging watch modes).
export function detectVerifyArgv(workspaceRoot) {
  if (!workspaceRoot) return null;
  let pkg = null;
  try {
    pkg = JSON.parse(readFileSync(join(workspaceRoot, 'package.json'), 'utf8'));
  } catch {
    pkg = null;
  }
  const scripts = pkg && typeof pkg.scripts === 'object' && pkg.scripts ? pkg.scripts : {};
  for (const name of ['typecheck', 'check']) {
    if (typeof scripts[name] === 'string' && scripts[name].trim()) {
      return [process.platform === 'win32' ? 'npm.cmd' : 'npm', 'run', '--silent', name];
    }
  }
  if (!existsSync(join(workspaceRoot, 'tsconfig.json'))) return null;
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  if (!Object.hasOwn(deps, 'typescript')) return null;
  if (!existsSync(join(workspaceRoot, 'node_modules', 'typescript', 'bin', 'tsc'))) return null;
  return ['node', 'node_modules/typescript/bin/tsc', '--noEmit'];
}

// Extract non-secret `[user] name/email` from jj/git INI/TOML config files so jj commits
// authored inside the confined HOME keep a valid pushable identity without exposing host dotfiles.
function readUserSection(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return {};
  }
  let inUser = false;
  const found = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    if (trimmed.startsWith('[')) {
      inUser = /^\[user\]$/i.test(trimmed);
      continue;
    }
    if (!inUser) continue;
    const m = /^(name|email)\s*=\s*(.+)$/.exec(trimmed);
    if (!m) continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val && !found[m[1]]) found[m[1]] = val;
  }
  return found;
}

function resolveVcsIdentity(workspaceRoot, env = {}) {
  let name = env.JJ_USER?.trim() || env.GIT_AUTHOR_NAME?.trim() || '';
  let email = env.JJ_EMAIL?.trim() || env.GIT_AUTHOR_EMAIL?.trim() || '';
  if (name && email) return { name, email };
  const hostHome = env.HOME || homedir();
  const candidates = [
    workspaceRoot && join(workspaceRoot, '.git', 'config'),
    workspaceRoot && join(workspaceRoot, '.jj', 'repo', 'store', 'git', 'config'),
    hostHome && join(hostHome, '.config', 'jj', 'config.toml'),
    hostHome && join(hostHome, '.gitconfig'),
  ].filter(Boolean);
  for (const path of candidates) {
    const hit = readUserSection(path);
    if (!name && hit.name) name = hit.name;
    if (!email && hit.email) email = hit.email;
    if (name && email) break;
  }
  return { name: name || null, email: email || null };
}

export class Config {
  static load(options = {}) {
    const env = options.env ?? process.env;
    const userConfig = loadUserConfig({ configPath: options.configPath, env: options.env });
    const workspaceRoot = options.workspaceRoot ?? process.cwd();
    const projectFiles = inspectProjectTrust({ ...options, workspaceRoot });
    const trustedFile = (name) => projectFiles.find((file) => file.name === name && file.trusted);
    const mcpServers = {
      ...(userConfig.mcpServers ?? {}),
      ...parseWorkspaceMcpServers(trustedFile('mcp.json')),
      ...(options.mcpServers ? validateMcpServers(options.mcpServers) : {}),
    };
    const hooksEnabled = resolveHooksEnabled(options.hooksEnabled, env);
    const userHooks = hooksEnabled
      ? mergeUserHooks(
          mergeUserHooks(userConfig.hooks ?? emptyUserHooks(), parseWorkspaceHooks(trustedFile('hooks.json'))),
          options.userHooks ? validateUserHooks(options.userHooks, (msg) => new ConfigError(msg)) : emptyUserHooks(),
        )
      : emptyUserHooks();
    const resolvedConfigPath = resolveConfigPath({ configPath: options.configPath, env: options.env });
    const userCommandsDir =
      options.userCommandsDir !== undefined
        ? options.userCommandsDir
        : resolvedConfigPath
          ? join(dirname(resolvedConfigPath), 'commands')
          : null;
    // Inherit host environment for MCP servers (PATH, HOME, server-specific tokens), but never
    // leak LLM provider API keys by default; users can still pass them explicitly in server.env.
    const mcpEnv = { ...env };
    for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VENICE_API_KEY', 'JJH_API_KEY']) {
      delete mcpEnv[key];
    }
    const provider = options.provider ?? env.JJH_PROVIDER?.trim() ?? userConfig.provider ?? 'mock';
    const anthropic = provider === 'anthropic';
    const venice = provider === 'venice';
    // Provider key env var and base URL; the provider-specific key wins over the generic JJH_API_KEY fallback.
    const providerKeyEnv = anthropic ? 'ANTHROPIC_API_KEY' : venice ? 'VENICE_API_KEY' : 'OPENAI_API_KEY';
    // An exported-but-empty variable (e.g. VENICE_API_KEY=) is unset, so it falls through to JJH_API_KEY.
    // An explicit empty option stays empty and is rejected by the missing-key guard instead.
    const envKey = (name) => (env[name]?.trim() ? env[name] : undefined);
    // A whitespace-only explicit key is as good as no key: normalise it to '' (still not falling through to env).
    const explicitKey = typeof options.apiKey === 'string' && !options.apiKey.trim() ? '' : options.apiKey;
    const providerKey = envKey(providerKeyEnv);
    const genericKey = envKey('JJH_API_KEY');
    let apiKey = null;
    let apiKeySource = null;
    if (explicitKey !== undefined) {
      apiKey = explicitKey;
      apiKeySource = explicitKey ? '--api-key' : null;
    } else if (providerKey !== undefined) {
      apiKey = providerKey;
      apiKeySource = providerKeyEnv;
    } else if (genericKey !== undefined) {
      apiKey = genericKey;
      apiKeySource = 'JJH_API_KEY';
    }
    const normaliseHeadroom = (value) => {
      const trimmed = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
      return trimmed || null;
    };
    const toHeadroomBase = (url) => (url ? (anthropic || /\/v1$/.test(url) ? url : `${url}/v1`) : null);
    const explicitHeadroomUrl = normaliseHeadroom(options.headroomUrl);
    const headroomUrl = explicitHeadroomUrl ?? normaliseHeadroom(env.JJH_HEADROOM_URL) ?? normaliseHeadroom(userConfig.headroomUrl);
    const explicitHeadroomBaseUrl = toHeadroomBase(explicitHeadroomUrl);
    const headroomBaseUrl = toHeadroomBase(headroomUrl);
    const baseUrl =
      options.baseUrl ??
      explicitHeadroomBaseUrl ??
      env.JJH_BASE_URL ??
      userConfig.baseUrl ??
      headroomBaseUrl ??
      (anthropic
        ? env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com'
        : venice
          ? env.VENICE_BASE_URL ?? 'https://api.venice.ai/api/v1'
          : env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1');
    const model = options.model ?? env.JJH_MODEL ?? userConfig.model ?? (anthropic ? null : venice ? 'deepseek-v4-1-flash-1017-uncensored' : 'gpt-4o-mini');
    // Fallback models are tried in order when the primary model fails (live providers only).
    const rawFallback = options.fallbackModels ?? env.JJH_FALLBACK_MODELS ?? userConfig.fallbackModels;
    const fallbackModels =
      rawFallback === undefined || rawFallback === null || rawFallback === ''
        ? []
        : validateFallbackModels(rawFallback, (msg) => new ConfigError(msg)).filter((m) => m !== model);
    // Anthropic has no default: a guessed ID can be wrong or retired, so createRuntime requires an explicit one.
    const modelPricing = {
      ...(userConfig.modelPricing ?? {}),
      ...(options.modelPricing ? validateModelPricing(options.modelPricing, (msg) => new ConfigError(msg)) : {}),
    };
    const rawMaxCost =
      options.maxCostUsd !== undefined
        ? options.maxCostUsd
        : env.JJH_MAX_COST !== undefined && env.JJH_MAX_COST !== ''
          ? env.JJH_MAX_COST
          : userConfig.maxCostUsd;
    const maxCostUsd = parseMaxCostUsd(rawMaxCost, (msg) => new ConfigError(msg));
    if (maxCostUsd !== null && !options.lenientPricing && !options.lenientJjBin && model && !resolveModelPricing(model, modelPricing)) {
      throw new ConfigError(
        `--max-cost requires known pricing for model "${model}"; set modelPricing in config or use a priced model`,
        'COST_PRICING_UNKNOWN',
      );
    }
    if (maxCostUsd !== null && !options.lenientPricing && !options.lenientJjBin) {
      for (const fallbackModel of fallbackModels) {
        if (!resolveModelPricing(fallbackModel, modelPricing)) {
          throw new ConfigError(
            `--max-cost requires known pricing for fallback model "${fallbackModel}"; set modelPricing in config or use a priced model`,
            'COST_PRICING_UNKNOWN',
          );
        }
      }
    }
    const jjBin = resolveJjBin(env, options.jjBin, { lenient: Boolean(options.lenientJjBin) });
    const allowlistExtra = options.execAllowlist
      ? [...options.execAllowlist]
      : env.JJH_EXEC_ALLOWLIST
        ? env.JJH_EXEC_ALLOWLIST.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
    // --exec-allowlist / JJH_EXEC_ALLOWLIST extend the defaults; they never remove jj/git/node/rg/ls/cat.
    const allowlist = [...new Set([...DEFAULT_ALLOWLIST, basename(jjBin), ...allowlistExtra])];
    // Repo instructions file injected into every session (relative to the workspace). `none` disables it.
    const rawInstructions = options.instructions ?? env.JJH_INSTRUCTIONS ?? 'AGENTS.md';
    const instructions = rawInstructions === null || /^(none|off)$/i.test(rawInstructions) ? null : rawInstructions;
    // Project skills (`.agents/skills/*/SKILL.md`) are injected after the instructions file.
    const rawSkills = options.skills ?? env.JJH_SKILLS ?? '.agents/skills/*/SKILL.md';
    const skills = rawSkills === null || /^(none|off)$/i.test(rawSkills) ? null : String(rawSkills);
    // Plain Markdown cross-session memory: global (~/.jjh/memory.md) + project (.jjh/memory.md).
    // `--memory none` or `JJH_MEMORY=off` disables; `--memory <file>` loads only that file.
    const rawMemory = options.memory !== undefined ? options.memory : env.JJH_MEMORY;
    let memory = 'default';
    if (rawMemory === null || rawMemory === false || (rawMemory !== undefined && /^(none|off|0|false)$/i.test(String(rawMemory).trim()))) {
      memory = null;
    } else if (rawMemory !== undefined && String(rawMemory).trim() !== '') {
      memory = String(rawMemory).trim();
    }
    const rawMemoryCap = options.memoryMaxBytes ?? env.JJH_MEMORY_MAX_BYTES;
    const memoryMaxBytes =
      rawMemoryCap !== undefined && Number.isFinite(Number(rawMemoryCap)) && Number(rawMemoryCap) > 0
        ? Math.floor(Number(rawMemoryCap))
        : 8192;
    const globalMemoryPath =
      options.globalMemoryPath !== undefined
        ? options.globalMemoryPath
        : provider === 'replay'
          ? null
          : resolvedConfigPath
            ? join(dirname(resolvedConfigPath), 'memory.md')
            : null;
    const defaultGlobalMemoryPath = join(homedir(), '.jjh', 'memory.md');
    const globalMemoryDisplayPath =
      globalMemoryPath === defaultGlobalMemoryPath ? '~/.jjh/memory.md' : globalMemoryPath;
    // A user-supplied verification command is trusted config, not a model-generated tool call.
    // Add its argv[0] so the (model-facing) allowlist does not silently veto the verifier — which
    // would fail every verify and, with rollback enabled, could roll back otherwise-good edits.
    const detected = options.verifyArgv ? undefined : trustedFile('verify');
    const verifyApproval = options.verifyApproval ?? (detected ? createVerifyApproval(detected.raw) : null);
    const verifyArgv = options.verifyArgv ?? verifyApproval?.argv ?? null;
    if (Array.isArray(verifyArgv) && typeof verifyArgv[0] === 'string' && verifyArgv[0]) {
      allowlist.push(verifyArgv[0]);
    }
    const secretValues = [apiKey];
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === 'string' && value.length >= 6 && /(KEY|TOKEN|SECRET|PASSWORD|PASS)$/i.test(key)) {
        secretValues.push(value);
      }
    }
    const redactor = createRedactor({ secrets: (options.secrets ?? secretValues).filter(Boolean) });
    // Minimal child env: never inherit the host HOME (and ~/.ssh etc.) unless explicitly overridden.
    // The confined HOME lives in harness state, outside the workspace: tools that write to $HOME
    // (e.g. jj repo metadata) would otherwise dirty the worktree the agent is inspecting.
    // Forward non-secret VCS author identity (JJ_USER / JJ_EMAIL) when present in env or repo/user
    // config so jj commits created inside the confined HOME remain pushable.
    const sandbox = options.sandbox ?? env.JJH_SANDBOX ?? userConfig.sandbox ?? 'local';
    if (!SANDBOXES.has(sandbox)) {
      throw new ConfigError(`sandbox must be one of: ${[...SANDBOXES].join(', ')}; got "${sandbox}"`);
    }
    const seatbeltBin = options.seatbeltBin ?? DEFAULT_SEATBELT_BIN;
    const platform = options.platform ?? process.platform;
    if (sandbox === 'seatbelt' && !options.lenientJjBin) {
      if (platform !== 'darwin') {
        throw new ConfigError(
          `--sandbox seatbelt requires macOS (darwin), got "${platform}"; use --sandbox docker or --sandbox local`,
          'SEATBELT_UNSUPPORTED',
        );
      }
      if (!existsSync(seatbeltBin)) {
        throw new ConfigError(`macOS sandbox-exec not found at ${seatbeltBin}`, 'SEATBELT_NOT_FOUND');
      }
    }
    const rawToolConcurrency = options.toolConcurrency ?? env.JJH_TOOL_CONCURRENCY ?? 4;
    const toolConcurrency = Number(rawToolConcurrency);
    if (!Number.isInteger(toolConcurrency) || toolConcurrency < 1 || toolConcurrency > 16) {
      throw new ConfigError(
        `--tool-concurrency / JJH_TOOL_CONCURRENCY must be an integer between 1 and 16 (1 = sequential); got "${rawToolConcurrency}"`,
      );
    }
    const positiveInteger = (raw, flag, name) => {
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 1) {
        throw new ConfigError(`--${flag} / ${name} must be a positive integer; got "${raw}"`);
      }
      return value;
    };
    const maxReadBytes = positiveInteger(
      options.maxReadBytes ?? env.JJH_MAX_READ_BYTES ?? 2 * 1024 * 1024,
      'max-read-bytes',
      'JJH_MAX_READ_BYTES',
    );
    const maxGlobResults = positiveInteger(
      options.maxGlobResults ?? env.JJH_MAX_GLOB_RESULTS ?? 500,
      'max-glob-results',
      'JJH_MAX_GLOB_RESULTS',
    );
    const jjIdentity = resolveVcsIdentity(workspaceRoot, env);
    const workspaceKey = createHash('sha256').update(resolve(workspaceRoot)).digest('hex').slice(0, 12);
    const childEnv = {
      PATH: env.PATH ?? '/usr/bin:/bin',
      HOME: join(homedir(), '.jjh', 'home', workspaceKey),
      LANG: env.LANG ?? 'C.UTF-8',
      TMPDIR: env.TMPDIR ?? '/tmp',
      ...(jjIdentity.name ? { JJ_USER: jjIdentity.name } : {}),
      ...(jjIdentity.email ? { JJ_EMAIL: jjIdentity.email } : {}),
      ...(options.childEnv ?? {}),
    };
    return {
      workspaceRoot,
      model,
      provider,
      apiKey,
      apiKeySource,
      baseUrl,
      headroomUrl,
      jjBin,
      allowlist,
      childEnv,
      redactor,
      sessionDir: options.sessionDir ?? env.JJH_SESSION_DIR ?? userConfig.sessionDir ?? join(homedir(), '.jjh', 'sessions'),
      spillDir: options.spillDir ?? join(workspaceRoot, '.jjh', 'spill'),
      instructions,
      skills,
      memory,
      memoryMaxBytes,
      globalMemoryPath,
      globalMemoryDisplayPath,
      contextWindow: options.contextWindow ?? (Number(env.JJH_CONTEXT_WINDOW) || 128000),
      compactionMargin: options.compactionMargin ?? 8192,
      recentTurns: options.recentTurns ?? 2,
      toolResultMaxBytes: options.toolResultMaxBytes ?? 4096,
      toolConcurrency,
      maxSteps: options.maxSteps ?? 16,
      maxCostUsd,
      modelPricing,
      fallbackModels,
      maxContinuations: options.maxContinuations ?? 2,
      verifyArgv,
      verifyApproval,
      jjSnapshot: Boolean(options.jjSnapshot || options.rollbackOnVerifyFail),
      rollbackOnVerifyFail: Boolean(options.rollbackOnVerifyFail),
      rollbackScope: options.rollbackScope === 'mutation' ? 'mutation' : 'turn',
      goal: options.goal ?? null,
      pinned: Boolean(options.pinned),
      pinnedFiles: options.pinnedFiles ?? [],
      sandbox,
      seatbeltBin,
      rtk: parseRtkMode(options.rtk ?? env.JJH_RTK ?? userConfig.rtk),
      permissionMode: options.permissionMode ?? userConfig.permissionMode ?? 'default',
      outputFormat: options.outputFormat ?? userConfig.outputFormat ?? 'text',
      rtkBin: options.rtkBin ?? env.JJH_RTK_BIN ?? 'rtk',
      rtkTimeoutMs: options.rtkTimeoutMs ?? (Number(env.JJH_RTK_TIMEOUT_MS) || 2000),
      mcpServers,
      mcpEnv,
      untrustedProjectFiles: projectFiles.filter((file) => !file.trusted).map((file) => file.label),
      hooksEnabled,
      userHooks,
      userCommandsDir,
      dockerImage: options.dockerImage ?? env.JJH_DOCKER_IMAGE ?? 'node:24-alpine',
      dockerBin: options.dockerBin ?? env.JJH_DOCKER_BIN ?? 'docker',
      maxReadBytes,
      maxGlobResults,
      retention: resolveRetentionPolicy(options.retention ?? parseRetentionEnv(env.JJH_RETENTION_POLICY)),
    };
  }
}

// UI environment seam: the only place terminal/theme variables are read (D2). Callers hand the plain
// object to src/cli/ui, which stays free of process access. Pass `env` in tests.
export function readUiEnv(env = process.env) {
  const pick = (key) => (env[key] === undefined ? undefined : String(env[key]));
  return {
    theme: pick('CLI_THEME'),
    themeAlt: pick('CLI_THEME_ALT'),
    noColor: pick('NO_COLOR'),
    forceColor: pick('FORCE_COLOR'),
    colorterm: pick('COLORTERM'),
    term: pick('TERM'),
    termProgram: pick('TERM_PROGRAM'),
    wtSession: pick('WT_SESSION'),
    lang: pick('LC_ALL') || pick('LC_CTYPE') || pick('LANG'),
    ascii: pick('CLI_ASCII'),
    nerdFont: pick('CLI_NERD_FONT'),
    reduceMotion: pick('CLI_REDUCE_MOTION') ?? pick('REDUCE_MOTION'),
    home: pick('HOME'),
  };
}
