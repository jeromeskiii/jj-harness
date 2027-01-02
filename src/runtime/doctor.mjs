// `jjh doctor`: environment checks. Every external effect (process spawn, network, fs probe) is
// injectable so the checks are unit-testable; defaults hit the real system.
import { spawnSync } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createMcpManager } from './mcp-client.mjs';
import { loadCustomCommands } from './commands.mjs';
import { listMemorySources } from './memory.mjs';
import { DEFAULT_SEATBELT_BIN } from './sandbox-seatbelt.mjs';
import { USER_HOOK_EVENTS } from './user-hooks.mjs';

export const MIN_NODE_MAJOR = 24;

const ok = (name, detail) => ({ name, status: 'ok', detail });
const warn = (name, detail) => ({ name, status: 'warn', detail });
const fail = (name, detail) => ({ name, status: 'fail', detail });
const skip = (name, detail) => ({ name, status: 'skip', detail });

function defaultRun(command, args, { env, timeoutMs = 5000 } = {}) {
  const res = spawnSync(command, args, { encoding: 'utf8', timeout: timeoutMs, env });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', error: res.error };
}

export function checkNode(version = process.versions.node) {
  const major = Number(version.split('.')[0]);
  return major >= MIN_NODE_MAJOR
    ? ok('node', `v${version}`)
    : fail('node', `v${version}; jjh requires Node ${MIN_NODE_MAJOR}+`);
}

export function checkJj(config, run) {
  const res = run(config.jjBin, ['--version'], { env: config.childEnv });
  if (res.error || res.status !== 0) {
    const why = res.error?.code === 'ENOENT' ? 'not found' : (res.stderr || res.error?.message || `exit ${res.status}`).trim();
    return fail('jj', `${config.jjBin}: ${why} (install jj, or set --jj-bin / JJH_JJ_BIN)`);
  }
  return ok('jj', `${config.jjBin}: ${res.stdout.trim()}`);
}

export function checkWorkspace(config, exists = existsSync) {
  return exists(join(config.workspaceRoot, '.jj'))
    ? ok('workspace', `${config.workspaceRoot} has a jj workspace`)
    : warn('workspace', `${config.workspaceRoot} has no .jj directory; jj_* tools need a colocated jj workspace`);
}

export function checkDocker(config, run) {
  const needed = config.sandbox === 'docker';
  const res = run(config.dockerBin, ['version', '--format', '{{.Server.Version}}'], { env: config.childEnv, timeoutMs: 10000 });
  if (res.error || res.status !== 0) {
    const detail = `${config.dockerBin}: daemon not reachable`;
    return needed ? fail('docker', `${detail} (--sandbox docker is selected)`) : warn('docker', `${detail} (only needed for --sandbox docker)`);
  }
  return ok('docker', `server ${res.stdout.trim()}`);
}

export function checkSeatbelt(config, run, { platform = process.platform } = {}) {
  const needed = config.sandbox === 'seatbelt';
  if (platform !== 'darwin') {
    return needed
      ? fail('seatbelt', `--sandbox seatbelt requires macOS (darwin), got "${platform}"`)
      : skip('seatbelt', `macOS only (host is ${platform})`);
  }
  const bin = config.seatbeltBin ?? DEFAULT_SEATBELT_BIN;
  const res = run(bin, ['-p', '(version 1)(allow default)(deny network*)', '/usr/bin/true'], {
    env: config.childEnv,
    timeoutMs: 5000,
  });
  if (res.error || res.status !== 0) {
    const why = res.error?.code === 'ENOENT' ? 'not found' : (res.stderr || res.error?.message || `exit ${res.status}`).trim();
    const detail = `${bin}: ${why}`;
    return needed ? fail('seatbelt', `${detail} (--sandbox seatbelt is selected)`) : warn('seatbelt', `${detail} (only needed for --sandbox seatbelt)`);
  }
  return ok('seatbelt', `${bin} available for --sandbox seatbelt`);
}

export function checkSessionDir(config, access = accessSync, exists = existsSync) {
  const dir = config.sessionDir;
  if (!exists(dir)) return ok('session-dir', `${dir} (will be created on first run)`);
  try {
    access(dir, fsConstants.W_OK);
    return ok('session-dir', `${dir} is writable`);
  } catch {
    return fail('session-dir', `${dir} is not writable`);
  }
}

// Model-listing endpoints are free and need only the key, so they validate a key without spending tokens.
function keyProbe(config) {
  if (config.provider === 'anthropic') {
    return {
      url: `${config.baseUrl.replace(/\/+$/, '')}/v1/models`,
      headers: { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' },
    };
  }
  return { url: `${config.baseUrl.replace(/\/+$/, '')}/models`, headers: { authorization: `Bearer ${config.apiKey}` } };
}

export async function checkApiKey(config, { online = false, fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  if (config.provider !== 'openai' && config.provider !== 'anthropic' && config.provider !== 'venice') {
    return skip('api-key', `provider ${config.provider} needs no key (pass --provider openai|anthropic|venice to check one)`);
  }
  const providerKeyEnv =
    config.provider === 'anthropic'
      ? 'ANTHROPIC_API_KEY'
      : config.provider === 'venice'
        ? 'VENICE_API_KEY'
        : 'OPENAI_API_KEY';
  if (!config.apiKey) return fail('api-key', `no key for ${config.provider} (set ${providerKeyEnv} or JJH_API_KEY)`);
  const via = config.apiKeySource ? ` (${config.apiKeySource})` : '';
  if (!online) return ok('api-key', `present${via} (pass --online to validate it against the provider)`);
  const { url, headers } = keyProbe(config);
  try {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 401 || res.status === 403) return fail('api-key', `rejected by ${url} (HTTP ${res.status})${via}`);
    if (!res.ok) return warn('api-key', `${url} answered HTTP ${res.status}; key${via} not confirmed`);
    return ok('api-key', `accepted by ${url}${via}`);
  } catch (err) {
    return warn('api-key', `could not reach ${url}: ${err.name === 'TimeoutError' ? 'timed out' : err.message}`);
  }
}

export function checkModel(config) {
  if (config.provider !== 'openai' && config.provider !== 'anthropic' && config.provider !== 'venice') {
    return skip('model', `provider ${config.provider} needs no model`);
  }
  if (!config.model) return fail('model', `${config.provider} has no default model (set --model or JJH_MODEL)`);
  return ok('model', config.model);
}

export async function checkMcp(config, { managerFactory = createMcpManager } = {}) {
  const servers = config.mcpServers ?? {};
  const enabled = Object.entries(servers).filter(([, definition]) => definition && !definition.disabled);
  if (enabled.length === 0) return skip('mcp', 'no MCP servers configured');
  const manager = managerFactory({ servers, workspaceRoot: config.workspaceRoot, baseEnv: config.mcpEnv ?? {} });
  try {
    const results = await manager.inspect();
    const parts = results.map((r) =>
      r.ok ? `${r.name}: ${r.toolCount} tool${r.toolCount === 1 ? '' : 's'}` : `${r.name}: FAILED ${r.error}`,
    );
    return results.every((r) => r.ok) ? ok('mcp', parts.join('; ')) : fail('mcp', parts.join('; '));
  } catch (err) {
    return fail('mcp', err?.message ?? String(err));
  } finally {
    await manager.close().catch(() => {});
  }
}

export function checkCommands(config) {
  const cmds = loadCustomCommands({
    workspaceRoot: config.workspaceRoot,
    userCommandsDir: config.userCommandsDir,
  });
  if (cmds.length === 0) return skip('commands', 'no custom commands (.jjh/commands/*.md)');
  const preview = cmds.slice(0, 6).map((c) => c.name).join(', ');
  const more = cmds.length > 6 ? ` (+${cmds.length - 6} more)` : '';
  return ok('commands', `${cmds.length} custom command${cmds.length === 1 ? '' : 's'}: ${preview}${more}`);
}

export function checkHooks(config) {
  if (config.hooksEnabled === false) return skip('hooks', 'disabled (--no-hooks / JJH_HOOKS=off)');
  const parts = [];
  for (const event of USER_HOOK_EVENTS) {
    const enabled = (config.userHooks?.[event] ?? []).filter((h) => h && !h.disabled);
    if (enabled.length > 0) parts.push(`${event}=${enabled.length}`);
  }
  if (parts.length === 0) return skip('hooks', 'no lifecycle hooks configured');
  return ok('hooks', parts.join(', '));
}

export function checkProjectTrust(config) {
  const files = config.untrustedProjectFiles ?? [];
  if (files.length === 0) return skip('trust', 'nothing from this project is waiting for trust');
  return warn('trust', `ignored until trusted: ${files.join(', ')} (start jjh here to review, or pass --trust-project)`);
}

export function checkMemory(config) {
  if (config.memory === null) return skip('memory', 'disabled (--memory none / JJH_MEMORY=off)');
  const sources = listMemorySources(config);
  const active = sources.filter((s) => s.exists && s.bytes > 0);
  if (active.length === 0) return skip('memory', 'no memory files (~/.jjh/memory.md or .jjh/memory.md)');
  const parts = active.map(
    (s) => `${s.scope}: ${s.displayPath} (${s.entries.length} entr${s.entries.length === 1 ? 'y' : 'ies'}, ${s.bytes}/${s.maxBytes} B${s.truncated ? ', truncated' : ''})`,
  );
  return active.some((s) => s.truncated) ? warn('memory', parts.join('; ')) : ok('memory', parts.join('; '));
}

/** Run every check. `ok` is false when any check failed; warnings and skips do not fail the run. */
export async function runDoctor(config, { online = false, run = defaultRun, fetchImpl, nodeVersion, platform = process.platform } = {}) {
  const checks = [
    checkNode(nodeVersion),
    checkJj(config, run),
    checkWorkspace(config),
    checkDocker(config, run),
    checkSeatbelt(config, run, { platform }),
    checkSessionDir(config),
    checkModel(config),
    await checkApiKey(config, { online, fetchImpl }),
    await checkMcp(config),
    checkCommands(config),
    checkHooks(config),
    checkProjectTrust(config),
    checkMemory(config),
  ];
  return { ok: checks.every((c) => c.status !== 'fail'), checks };
}
