// D5: explicit composition root wiring the six modules with Disposable/AbortController lifecycles.
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Config } from './config.mjs';
import { LocalFs } from './fs-local.mjs';
import { LocalProcess } from './process-local.mjs';
import { createRtkRewriter } from './rtk.mjs';
import { DockerProcess } from './sandbox-docker.mjs';
import { SeatbeltProcess } from './sandbox-seatbelt.mjs';
import { PermissionPolicy, DEFAULT_PROMPT } from './permissions.mjs';
import { CompactionSubsystem } from './compaction.mjs';
import { createHooks } from './hooks.mjs';
import { createCostBudget } from './cost.mjs';
import { createMcpManager } from './mcp-client.mjs';
import { createSubagentRunner } from './subagents.mjs';
import { loadCustomCommands } from './commands.mjs';
import { readMemoryFile, resolveMemorySources } from './memory.mjs';
import { countEnabledHooks, createUserHookRunner } from './user-hooks.mjs';
import { gatewayFromPolicy, parseRisk } from './skill-gateway.mjs';
import { SYSTEM_PROMPT, PROMPT_TEMPLATE_VERSION } from './prompts.mjs';
import { SessionLog } from '../session/log.mjs';
import { repairToolPairing } from '../session/repair.mjs';
import { deriveMessages, payloadFingerprint, toolsFingerprint } from '../session/derive.mjs';
import { latestTodos, summarizeTodos } from '../session/todos.mjs';
import { createToolRegistry } from '../tools/registry.mjs';
import { createBuiltinTools } from '../tools/builtin.mjs';
import { createLoop } from '../loop/loop.mjs';
import { RetryingLlmAdapter } from '../llm/retry.mjs';
import { FallbackLlmAdapter } from '../llm/fallback.mjs';
import { MockLlmAdapter } from '../llm/adapters/mock.mjs';
import { OpenAiCompatibleAdapter } from '../llm/adapters/openai.mjs';
import { AnthropicMessagesAdapter } from '../llm/adapters/anthropic.mjs';
import {
  ReplayLlmAdapter,
  RecordingLlmAdapter,
  loadFixture,
  serializeFixture,
} from '../llm/fixture.mjs';

// Forwards every adapter method untouched, tapping `stream()` deltas for a UI observer.
// A throwing observer must never break a run or a retry.
function observingStream(llm, onDelta) {
  return new Proxy(llm, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop === 'stream') {
        return async function* observed(request) {
          for await (const delta of value.call(target, request)) {
            try {
              onDelta(delta);
            } catch {
              /* observer errors are not run errors */
            }
            yield delta;
          }
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function parseSkillSummary(content, skillPath) {
  const lines = String(content ?? '').split(/\r?\n/);
  let name = '';
  let description = '';
  let bodyStart = 0;
  if (lines[0]?.trim() === '---') {
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === '---') {
        bodyStart = i + 1;
        break;
      }
      const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (!m) continue;
      let value = m[2].trim();
      // YAML block scalar (`description: >` or `|` followed by indented lines): fold to one
      // compact index line instead of indexing the literal ">" character.
      if (/^[>|][+-]?$/.test(value)) {
        const parts = [];
        let j = i + 1;
        while (j < lines.length && (lines[j].trim() === '' || /^\s/.test(lines[j]))) {
          if (lines[j].trim() !== '') parts.push(lines[j].trim());
          j++;
        }
        value = parts.join(' ');
        i = j - 1;
      } else {
        value = value.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
      }
      if (m[1] === 'name' && !name) name = value;
      if (m[1] === 'description' && !description) description = value;
    }
  }
  if (!name) name = skillPath.split('/').slice(-2, -1)[0] || skillPath;
  if (!description) {
    description = (lines.slice(bodyStart).find((l) => l.trim()) ?? '').trim();
  }
  if (description.length > 600) description = `${description.slice(0, 597)}...`;
  return { name, description };
}

export function createRuntime(options = {}) {
  const config = Config.load(options);
  const redactor = config.redactor;

  // Fail before a session file exists or a request leaves the machine ("Bearer null").
  if ((config.provider === 'openai' || config.provider === 'anthropic' || config.provider === 'venice') && !config.apiKey && !options.fetchImpl) {
    const names =
      config.provider === 'anthropic'
        ? 'ANTHROPIC_API_KEY or JJH_API_KEY'
        : config.provider === 'venice'
          ? 'VENICE_API_KEY or JJH_API_KEY'
          : 'OPENAI_API_KEY or JJH_API_KEY';
    throw Object.assign(new Error(`${config.provider} provider requires an API key (${names}, or --api-key)`), {
      code: 'API_KEY_REQUIRED',
    });
  }

  if (config.provider === 'anthropic' && !config.model) {
    throw Object.assign(new Error('anthropic provider requires a model (--model or JJH_MODEL); there is no default'), {
      code: 'MODEL_REQUIRED',
    });
  }

  // The workspace root is the confinement base for every seam; create it if it does not exist
  // (previously happened implicitly via the confined HOME that lived inside the workspace).
  mkdirSync(config.workspaceRoot, { recursive: true });

  const subagentRef = { current: null };
  const builtinTools = createBuiltinTools({
    subagents: {
      run: (args, ctx) => {
        if (!subagentRef.current) {
          return { ok: false, error: { code: 'SUBAGENTS_DISABLED', message: 'subagents are disabled in this runtime' } };
        }
        return subagentRef.current.run(args, ctx);
      },
    },
  });
  const knownToolNames = new Set(builtinTools.map((t) => t.name));
  const validateToolFilter = (list, flag) => {
    if (list === undefined || list === null) return null;
    if (!Array.isArray(list)) {
      throw Object.assign(new Error(`${flag} must be a list of tool names`), { code: 'CLI_USAGE', exit: 2 });
    }
    for (const name of list) {
      const isMcpPattern = name === 'mcp' || name === 'mcp__*' || name.startsWith('mcp__');
      if (!knownToolNames.has(name) && !isMcpPattern) {
        throw Object.assign(
          new Error(`unknown tool "${name}" in ${flag} (available: ${[...knownToolNames].sort().join(', ')}, or mcp__<server>__<tool>)`),
          { code: 'CLI_USAGE', exit: 2 },
        );
      }
    }
    return new Set(list);
  };
  const allowedSet = validateToolFilter(options.allowedTools, '--allowed-tools');
  const disallowedSet = validateToolFilter(options.disallowedTools, '--disallowed-tools');
  // Disallowed always wins over allowed (fail-closed).
  // Child subagent runtimes set `allowSubagents: false` so workers never recursively spawn subagents.
  const activeTools = builtinTools.filter((t) => {
    if (options.allowSubagents === false && t.name === 'task') return false;
    if (allowedSet && !allowedSet.has(t.name)) return false;
    if (disallowedSet && disallowedSet.has(t.name)) return false;
    return true;
  });

  const tools = createToolRegistry(activeTools);
  const toolsHash = toolsFingerprint(tools.definitions());

  // Skill gateway (opt-in via a skill policy): closed-registry exposure plus per-call
  // authorization. Every registered tool needs a policy; risk has no default.
  let skillGateway = null;
  if (options.skillPolicy !== undefined) {
    if (options.risk === undefined || options.risk === null) {
      throw Object.assign(new Error('--skill-policy requires --risk low|medium|high|critical (no implicit default)'), {
        code: 'RISK_REQUIRED',
        exit: 2,
      });
    }
    const policy = options.skillPolicy;
    if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
      throw Object.assign(new Error('invalid skill policy: expected a JSON object'), {
        code: 'SKILL_POLICY_INVALID',
        exit: 2,
      });
    }
    // Coverage is checked before construction so an incomplete policy is a typed usage error
    // (exit 2) instead of a generic construction failure (exit 1).
    const declared = new Set(
      (Array.isArray(policy.tools) ? policy.tools : [])
        .map((t) => t?.name)
        .filter((name) => typeof name === 'string'),
    );
    const owned = new Set(
      (Array.isArray(policy.skills) ? policy.skills : [])
        .flatMap((s) => (Array.isArray(s?.tools) ? s.tools : []))
        .filter((name) => typeof name === 'string'),
    );
    const missing = [
      ...new Set([
        ...tools.names().filter((name) => !declared.has(name)),
        ...[...owned].filter((name) => !declared.has(name)),
      ]),
    ];
    if (missing.length > 0) {
      throw Object.assign(new Error(`skill policy has no entry for tool(s): ${missing.join(', ')}`), {
        code: 'SKILL_POLICY_INCOMPLETE',
        exit: 2,
      });
    }
    let gateway;
    let taskDefaults;
    try {
      ({ gateway, taskDefaults } = gatewayFromPolicy(policy));
    } catch (err) {
      throw Object.assign(new Error(`invalid skill policy: ${err.message}`), {
        code: 'SKILL_POLICY_INVALID',
        exit: 2,
      });
    }
    let risk;
    try {
      risk = parseRisk(options.risk);
    } catch (err) {
      throw Object.assign(new Error(err.message), { code: 'RISK_INVALID', exit: 2 });
    }
    skillGateway = { gateway, taskDefaults, risk, confirmed: options.gatewayConfirmed === true };
  }

  if (options.resumePath && options.forkFromPath) {
    throw Object.assign(new Error('cannot pass both resumePath and forkFromPath'), { code: 'CLI_USAGE', exit: 2 });
  }

  let forkedParent = null;
  if (options.forkFromPath) {
    const parent = SessionLog.open({ path: options.forkFromPath, redact: redactor.redact, now: options.now });
    // Repair a dangling tool call in memory only; never mutate the parent log on disk.
    const parentCopy = new SessionLog({
      path: null,
      header: parent.header,
      events: parent.events.map((e) => ({ ...e })),
      redact: redactor.redact,
      now: options.now ?? (() => new Date().toISOString()),
    });
    if (!parent.sealed && !options.skipRepair) repairToolPairing(parentCopy);
    forkedParent = {
      sessionId: parent.header.sessionId,
      path: options.forkFromPath,
      messages: deriveMessages(parentCopy.entries()),
      hasInstructions: parent.find('context/instructions').length > 0,
      hasMemory: parent.find('context/memory').length > 0,
      todos: latestTodos(parent.events),
    };
  }

  const sessionId = options.resumePath
    ? undefined
    : options.sessionId ?? randomUUID();
  const sessionPath =
    options.resumePath ??
    options.sessionPath ??
    join(config.sessionDir, `${sessionId}.jsonl`);

  let session;
  if (options.resumePath) {
    session = SessionLog.open({ path: options.resumePath, redact: redactor.redact, now: options.now });
    if (session.sealed) {
      throw Object.assign(new Error(`cannot resume a sealed session: ${options.resumePath}`), { code: 'SESSION_SEALED' });
    }
  } else {
    session = SessionLog.create({
      path: sessionPath,
      workspaceRoot: config.workspaceRoot,
      model: options.model ?? config.model,
      pinned: config.pinned,
      toolsHash,
      sessionId,
      parentSessionId: forkedParent?.sessionId,
      now: options.now,
      redact: redactor.redact,
    });
  }

  // Provider adapter (D2 LLM seam) + E1 retry wrapper (retries live in the seam, not the loop).
  const primaryModel = options.model ?? config.model;
  const makeRawAdapter = (targetModel) => {
    if (config.provider === 'replay') {
      const fixture = options.fixture ?? loadFixture(options.fixturePath);
      return new ReplayLlmAdapter({
        fixture,
        promptTemplateVersion: options.promptTemplateVersion ?? PROMPT_TEMPLATE_VERSION,
        toolsHash,
        assertExhausted: options.assertFixtureExhausted ?? false,
      });
    }
    if (config.provider === 'openai' || config.provider === 'venice') {
      return new OpenAiCompatibleAdapter({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        model: targetModel,
        fetchImpl: options.fetchImpl,
      });
    }
    if (config.provider === 'anthropic') {
      return new AnthropicMessagesAdapter({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        model: targetModel,
        fetchImpl: options.fetchImpl,
      });
    }
    if (config.provider === 'mock') {
      return new MockLlmAdapter({ script: options.script ?? [{ kind: 'stream', text: 'ok' }] });
    }
    throw new Error(`unknown provider: ${config.provider}`);
  };
  // Live delta observers (the TUI) tap the raw adapter stream before RetryingLlmAdapter
  // buffers text_delta events for retry safety, without deltas entering the session log.
  const wrapRaw = (raw) =>
    typeof options.onStreamDelta === 'function' ? observingStream(raw, options.onStreamDelta) : raw;
  const makeRetrying = (raw) =>
    new RetryingLlmAdapter({
      inner: raw,
      maxAttempts: options.maxAttempts ?? 3,
      baseDelayMs: options.baseDelayMs ?? 200,
      maxDelayMs: options.maxDelayMs ?? 2000,
      sleep: options.sleep,
      random: options.random,
      onRetry: (info) => session.append('llm/retry', info),
    });

  const isLiveProvider = config.provider === 'openai' || config.provider === 'venice' || config.provider === 'anthropic';
  let inner = wrapRaw(makeRawAdapter(primaryModel));
  let retrying;
  if (isLiveProvider && config.fallbackModels.length > 0) {
    // C3: each model keeps its own retry budget; FallbackLlmAdapter switches on the next request
    // after a model-specific failure and stays on the model that answered.
    const targets = [{ model: primaryModel, inner: makeRetrying(inner) }];
    for (const fallbackModel of config.fallbackModels) {
      targets.push({ model: fallbackModel, inner: makeRetrying(wrapRaw(makeRawAdapter(fallbackModel))) });
    }
    retrying = new FallbackLlmAdapter({
      targets,
      onFallback: (info) => session.append('llm/fallback', info),
    });
  } else {
    retrying = makeRetrying(inner);
  }

  let recorder = null;
  let llm = retrying;
  if (options.recordFixturePath || options.recordFixture) {
    recorder = new RecordingLlmAdapter({
      inner: retrying,
      redactor: (v) => redactor.redact(v),
      header: {
        promptTemplateVersion: PROMPT_TEMPLATE_VERSION,
        model: primaryModel,
        toolsHash,
        prompt: options.prompt,
        goal: config.goal,
        recordedAt: options.recordedAt ?? session.header.createdAt,
      },
    });
    llm = recorder;
  }

  // System prefix is logged first so derive keeps system at index 0 (K1 frozen prefix).
  if (session.find('system').length === 0) {
    session.append('system', {
      text: SYSTEM_PROMPT,
      templateVersion: PROMPT_TEMPLATE_VERSION,
      toolsHash,
      toolNames: tools.names(),
    });
  }

  // Linked continuation (fork): seed derived history via a v1 compaction snapshot so the parent
  // stays immutable and sealed while the new session validates cleanly under replay.
  if (forkedParent) {
    const preMessagesHash = payloadFingerprint(deriveMessages(session.entries()));
    const postMessagesHash = payloadFingerprint(forkedParent.messages);
    session.append('compaction', {
      reason: 'fork',
      parentSessionId: forkedParent.sessionId,
      parentSessionPath: forkedParent.path,
      preMessagesHash,
      postMessages: forkedParent.messages,
      postMessagesHash,
    });
    if (forkedParent.todos.length > 0) {
      session.append('todo/update', {
        todos: forkedParent.todos,
        counts: summarizeTodos(forkedParent.todos),
        inheritedFrom: forkedParent.sessionId,
      });
    }
  }

  // Seams (D2) — all side effects go through these, and all are audited into the session log.
  // The confined child HOME is created lazily by the process seam on first spawn, so read-only
  // runs never create directories.
  const audit = (event) => session.append(event.type, event.data);
  const fs = new LocalFs({
    root: config.workspaceRoot,
    audit,
    maxReadBytes: config.maxReadBytes,
    maxGlobResults: config.maxGlobResults,
  });
  const rtkRewriter =
    config.sandbox === 'docker'
      ? null
      : createRtkRewriter({
          mode: config.rtk,
          bin: config.rtkBin,
          pathEnv: config.childEnv.PATH,
          timeoutMs: config.rtkTimeoutMs,
          spawnFn: options.spawnFn,
        });
  const proc =
    config.sandbox === 'docker'
      ? new DockerProcess({
          root: config.workspaceRoot,
          allowlist: config.allowlist,
          audit,
          env: config.childEnv,
          image: config.dockerImage,
          dockerBin: config.dockerBin,
          spawnFn: options.spawnFn,
        })
      : config.sandbox === 'seatbelt'
        ? new SeatbeltProcess({
            root: config.workspaceRoot,
            allowlist: config.allowlist,
            audit,
            env: config.childEnv,
            seatbeltBin: config.seatbeltBin,
            spawnFn: options.spawnFn,
            rewriter: rtkRewriter,
            platform: options.platform,
          })
        : new LocalProcess({
            root: config.workspaceRoot,
            allowlist: config.allowlist,
            audit,
            env: config.childEnv,
            spawnFn: options.spawnFn,
            rewriter: rtkRewriter,
          });

  const permissions = new PermissionPolicy({
    session,
    config,
    prompt: options.approvalPrompt ?? DEFAULT_PROMPT,
  });
  const compaction = new CompactionSubsystem({ config, session, llm });
  const costBudget = createCostBudget({
    maxCostUsd: config.maxCostUsd,
    session,
    defaultModel: config.model,
    customPricing: config.modelPricing,
    parentBudget: options.parentBudget ?? null,
    workerId: options.workerId ?? null,
  });
  const subagents =
    options.allowSubagents === false
      ? null
      : createSubagentRunner({
          config,
          session,
          process: proc,
          fs,
          runtimeFactory: createRuntime,
          baseOptions: options,
          allowedTools: allowedSet,
          disallowedTools: disallowedSet,
          costBudget,
        });
  subagentRef.current = subagents;
  const hasMcpServers = Object.values(config.mcpServers ?? {}).some((def) => def && !def.disabled);
  const mcp =
    options.mcpManager ??
    (hasMcpServers
      ? createMcpManager({ servers: config.mcpServers, workspaceRoot: config.workspaceRoot, baseEnv: config.mcpEnv })
      : null);
  const userHooks =
    countEnabledHooks(config.userHooks) > 0
      ? createUserHookRunner({
          hooks: config.userHooks,
          config,
          session,
          redactor,
          spawnFn: options.spawnFn,
        })
      : null;
  const reloadCommands = () =>
    loadCustomCommands({
      workspaceRoot: config.workspaceRoot,
      userCommandsDir: config.userCommandsDir,
    });
  const customCommands = reloadCommands();
  const hooks = createHooks({
    session,
    fs,
    process: proc,
    tools,
    permissions,
    compaction,
    config,
    redactor,
    llm,
    skillGateway,
    mcp,
    mcpAllowed: allowedSet,
    mcpDisallowed: disallowedSet,
    userHooks,
    costBudget,
  });
  const loop = createLoop({ session, llm, tools, hooks, config, fs, process: proc });

  // Repo instructions (default AGENTS.md): read once through the FS seam and captured as a
  // context/instructions event, so every provider sees the repo's rules from the first step.
  // Missing files are fine; resume and fork never duplicate the event.
  if (config.instructions && !forkedParent?.hasInstructions && session.find('context/instructions').length === 0) {
    try {
      const file = fs.read(config.instructions, { maxBytes: Math.min(config.maxReadBytes, 32768) });
      if (file.content.trim()) {
        const content = file.truncated
          ? `${file.content}\n...[repo instructions truncated at ${Buffer.byteLength(file.content)} of ${file.bytes} bytes]`
          : file.content;
        session.append('context/instructions', {
          path: file.path,
          content,
          bytes: file.bytes,
          truncated: Boolean(file.truncated),
        });
      }
    } catch {
      /* no instructions file, or unreadable: run without it */
    }
  }

  // Project skills (default `.agents/skills/*/SKILL.md`): injected as a compact index (name,
  // description, path) after repo instructions; the model reads the matching SKILL.md on demand.
  // One event per session; resume and fork never duplicate it.
  if (config.skills && !forkedParent?.hasInstructions) {
    const existing = new Set(session.find('context/instructions').map((e) => e.data?.path));
    if (!existing.has(config.skills)) {
      let skillPaths = [];
      try {
        skillPaths = fs.glob(config.skills);
      } catch {
        skillPaths = [];
      }
      const index = [];
      for (const skillPath of skillPaths) {
        try {
          const file = fs.read(skillPath, { maxBytes: Math.min(config.maxReadBytes, 16384) });
          if (!file.content.trim()) continue;
          const { name, description } = parseSkillSummary(file.content, skillPath);
          index.push({ name, description, path: skillPath });
        } catch {
          /* unreadable skill: skip it */
        }
      }
      if (index.length > 0) {
        const content = [
          'Project skills (read a SKILL.md with fs_read when its description matches the task):',
          ...index.map((s) => `- ${s.name}: ${s.description} [${s.path}]`),
        ].join('\n');
        session.append('context/instructions', {
          path: config.skills,
          content,
          bytes: Buffer.byteLength(content),
          truncated: false,
        });
      }
    }
  }

  // Cross-session Markdown memory: global (~/.jjh/memory.md) + project (.jjh/memory.md),
  // injected once per session as <memory> blocks, frozen for KV cache, preserved by compaction.
  if (config.memory !== null && !forkedParent?.hasMemory && session.find('context/memory').length === 0) {
    const cap = Math.min(config.maxReadBytes, config.memoryMaxBytes ?? 8192);
    for (const source of resolveMemorySources(config)) {
      let loaded = null;
      if (source.seamPath) {
        try {
          const file = fs.read(source.seamPath, { maxBytes: cap });
          if (file.content.trim()) {
            const redacted = redactor.redactString(file.content);
            const content = file.truncated
              ? `${redacted}\n...[memory truncated at ${Buffer.byteLength(redacted, 'utf8')} of ${file.bytes} bytes]`
              : redacted;
            loaded = { content, bytes: file.bytes, truncated: Boolean(file.truncated) };
          }
        } catch {
          /* missing or unreadable project memory file */
        }
      } else {
        loaded = readMemoryFile(source.path, { maxBytes: cap, redactor });
      }
      if (loaded) {
        session.append('context/memory', {
          scope: source.scope,
          path: source.displayPath,
          content: loaded.content,
          bytes: loaded.bytes,
          truncated: loaded.truncated,
        });
      }
    }
  }

  // Pinned files: read once through FS seam, captured as context/pin events (retained by compaction).
  const existingPins = new Set(session.find('context/pin').map((e) => e.data?.path));
  for (const pinPath of config.pinnedFiles) {
    if (existingPins.has(pinPath)) continue;
    const file = fs.read(pinPath);
    session.append('context/pin', { path: file.path, content: file.content });
  }

  if (options.resumePath && !options.skipRepair) {
    repairToolPairing(session);
  }

  let sealed = false;
  async function run({ text, attachments, signal, seal = options.seal ?? true } = {}) {
    const result = await loop.runTurn({ text, attachments, signal });
    if (options.assertFixtureExhausted && typeof inner.assertDrained === 'function') {
      inner.assertDrained();
    }
    if (options.recordFixturePath) {
      const fixture = recorder.toFixture();
      writeFileSync(options.recordFixturePath, serializeFixture(fixture), 'utf8');
    }
    if (options.recordFixture) options.recordFixture(recorder?.toFixture());
    if (seal && !sealed) {
      sealed = true;
      session.seal();
    }
    return result;
  }

  return {
    config,
    session,
    llm,
    inner,
    tools,
    fs,
    process: proc,
    permissions,
    compaction,
    costBudget,
    costSummary: () => costBudget.summary(),
    hooks,
    loop,
    mcp,
    subagents,
    userHooks,
    customCommands,
    reloadCommands,
    run,
    async close() {
      subagents?.abortAll?.();
      costBudget?.close?.();
      if (mcp) await mcp.close();
    },
    fixture: () => recorder?.toFixture(),
  };
}
