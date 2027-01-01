// D1: deriveMessages is versioned. Compaction events carry payload snapshots.
import { canonicalJson, deepClone, hashValue, sha256Hex } from './canonical.mjs';

export const DERIVE_VERSION = 1;
export const PROMPT_TEMPLATE_VERSION = 'jjh-prompt-1';

export class DeriveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DeriveError';
    this.code = code;
  }
}

function pushIfMeaningful(messages, msg) {
  if (!msg) return;
  if (msg.role === 'assistant') {
    const hasTools = Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0;
    if (!msg.content && !hasTools) return;
  }
  messages.push(msg);
}

// A tool result must directly follow the assistant message that issued its call (K2). Results
// normally arrive right after their call; a late one (crash repair after compaction retained an
// open call across a turn boundary) is placed after that message's existing contiguous results.
function insertToolResult(messages, result) {
  let at = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'assistant' && m.toolCalls?.some((t) => t.id === result.toolCallId)) {
      at = i + 1;
      while (at < messages.length && messages[at].role === 'tool') at++;
      break;
    }
  }
  messages.splice(at, 0, result);
}

// v1 derivation. This is the only place messages are derived from the log.
export function deriveV1(entries) {
  let messages = [];
  for (const entry of entries) {
    if (!entry || entry.type === 'header' || entry.type === 'header' || entry.role === 'header') continue;
    const data = entry.data ?? {};
    switch (entry.type) {
      case 'system':
        messages.push({ role: 'system', content: data.text ?? '' });
        break;
      case 'user/input': {
        const message = { role: 'user', content: data.text ?? '' };
        if (Array.isArray(data.attachments) && data.attachments.length > 0) {
          message.attachments = data.attachments.map((a) => {
            const item = {
              mime: a.mime,
              sha256: a.sha256,
              bytes: a.bytes,
            };
            if (a.name) item.name = a.name;
            if (a.omitted) item.omitted = true;
            else if (typeof a.data === 'string') item.data = a.data;
            return item;
          });
        }
        messages.push(message);
        break;
      }
      case 'context/delta':
        messages.push({ role: 'user', content: `<context_delta>\n${data.text ?? ''}\n</context_delta>` });
        break;
      case 'context/instructions': {
        const source = String(data.path ?? 'AGENTS.md').replace(/"/g, '&quot;');
        messages.push({
          role: 'user',
          content: `<repo_instructions path="${source}">\n${String(data.content ?? '').replace(/<\/repo_instructions/gi, '&lt;/repo_instructions')}\n</repo_instructions>`,
        });
        break;
      }
      case 'context/memory': {
        const source = String(data.path ?? 'memory.md').replace(/"/g, '&quot;');
        const scope = data.scope ? ` scope="${String(data.scope).replace(/"/g, '&quot;')}"` : '';
        messages.push({
          role: 'user',
          content: `<memory${scope} path="${source}">\n${String(data.content ?? '').replace(/<\/memory/gi, '&lt;/memory')}\n</memory>`,
        });
        break;
      }
      case 'context/pin':
        messages.push({
          role: 'user',
          content: `<pinned_file path="${data.path}">\n${data.content ?? ''}\n</pinned_file>`,
        });
        break;
      case 'llm/stream': {
        const a = data.assistant;
        if (a) {
          const message = { role: 'assistant', content: a.text ?? '' };
          if (Array.isArray(a.toolCalls) && a.toolCalls.length > 0) {
            message.toolCalls = a.toolCalls.map((t) => ({
              id: t.id,
              name: t.name,
              argsRaw: t.argsRaw,
            }));
          }
          if (Array.isArray(a.providerContent) && a.providerContent.length > 0) {
            message.providerContent = a.providerContent;
          }
          pushIfMeaningful(messages, message);
        }
        break;
      }
      case 'tool/result': {
        const result = {
          role: 'tool',
          toolCallId: data.toolCallId,
          name: data.name,
          content: data.content,
          isError: Boolean(data.isError),
        };
        if (data.aborted) result.aborted = true;
        insertToolResult(messages, result);
        break;
      }
      case 'compaction': {
        if (!Array.isArray(data.postMessages)) {
          throw new DeriveError('COMPACTION_SNAPSHOT_MISSING', `compaction event seq=${entry.seq} has no postMessages snapshot`);
        }
        messages = deepClone(data.postMessages);
        break;
      }
      default:
        break;
    }
  }
  return messages;
}

const DERIVERS = { [DERIVE_VERSION]: deriveV1 };

export function deriveMessages(entries, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new DeriveError('EMPTY_LOG', 'session log is empty');
  }
  const header = entries[0];
  if (!header || header.type !== 'header') {
    throw new DeriveError('MISSING_HEADER', 'first log line must be the header');
  }
  const version = options.version ?? header.deriveVersion ?? DERIVE_VERSION;
  const impl = options.derive ?? DERIVERS[version];
  if (!impl) {
    throw new DeriveError('UNSUPPORTED_DERIVE_VERSION', `derive version ${version} is not supported`);
  }
  if (!options.derive && version !== DERIVE_VERSION) {
    throw new DeriveError('UNSUPPORTED_DERIVE_VERSION', `derive version ${version} is not registered (current ${DERIVE_VERSION})`);
  }
  return impl(entries, options);
}

export function payloadFingerprint(messages) {
  return sha256Hex(canonicalJson(messages));
}

export function toolsFingerprint(tools) {
  return sha256Hex(canonicalJson(tools));
}

// K1/D1: request fingerprint binds template, tool schema list and derived payload.
export function requestFingerprint({ templateVersion, toolsHash, payloadHash }) {
  return sha256Hex(canonicalJson({ templateVersion, toolsHash, payloadHash }));
}

export function estimateTokens(messages) {
  // Deterministic local estimate (~4 chars per token), sufficient for thresholding.
  return Math.ceil(canonicalJson(messages).length / 4);
}

// D1 replay validator: re-derive each step and compare fingerprints with recorded ones.
export function validateReplay(entries, options = {}) {
  const result = { ok: true, checks: [], errors: [] };
  const fail = (message, detail = {}) => {
    result.ok = false;
    result.errors.push({ message, ...detail });
  };
  let header;
  try {
    header = entries[0];
    if (!header || header.type !== 'header') throw new Error('missing header');
    if (header.deriveVersion !== DERIVE_VERSION && !options.derive && !options.allowAnyVersion) {
      fail(`deriveVersion mismatch: log=${header.deriveVersion} harness=${DERIVE_VERSION}`, { seq: 0 });
    }
    deriveMessages(entries.slice(0, 1), options);
  } catch (err) {
    fail(`header/derive error: ${err.message}`, { seq: 0 });
    return result;
  }

  for (let i = 1; i < entries.length; i++) {
    const entry = entries[i];
    if (entry?.seq !== i) {
      fail(`non-contiguous seq at index ${i}: seq=${entry?.seq}`, { seq: entry?.seq });
    }
    if (!entry || (entry.type !== 'llm/request' && entry.type !== 'compaction' && entry.type !== 'system')) continue;
    if (entry.type === 'system') {
      if (entry.data?.templateVersion && entry.data.templateVersion !== header.promptTemplateVersion) {
        fail(`system templateVersion mismatch: event=${entry.data.templateVersion} header=${header.promptTemplateVersion}`, {
          seq: entry.seq,
        });
      }
      continue;
    }
    if (entry.type === 'llm/request') {
      let actual;
      try {
        const messages = deriveMessages(entries.slice(0, i + 1), options);
        actual = payloadFingerprint(messages);
      } catch (err) {
        fail(`derive failed at seq=${entry.seq}: ${err.message}`, { seq: entry.seq });
        continue;
      }
      const expected = entry.data?.payloadHash;
      const ok = actual === expected;
      result.checks.push({ seq: entry.seq, kind: 'llm/request', ok, expected, actual });
      if (!ok) fail(`payload fingerprint mismatch at seq=${entry.seq}`, { seq: entry.seq, expected, actual });
      const expectedRequestHash = requestFingerprint({
        templateVersion: entry.data?.templateVersion ?? header.promptTemplateVersion,
        toolsHash: entry.data?.toolsHash,
        payloadHash: expected,
      });
      const reqOk = expectedRequestHash === entry.data?.requestHash;
      result.checks.push({ seq: entry.seq, kind: 'llm/request-hash', ok: reqOk });
      if (!reqOk) fail(`request fingerprint mismatch at seq=${entry.seq}`, { seq: entry.seq });
      continue;
    }
    if (entry.type === 'compaction') {
      try {
        const preMessages = deriveMessages(entries.slice(0, i), options);
        const preHash = payloadFingerprint(preMessages);
        const preOk = entry.data?.preMessagesHash === undefined || preHash === entry.data.preMessagesHash;
        result.checks.push({ seq: entry.seq, kind: 'compaction-pre', ok: preOk });
        if (!preOk) fail(`compaction pre-snapshot mismatch at seq=${entry.seq}`, { seq: entry.seq });
        const postMessages = deriveMessages(entries.slice(0, i + 1), options);
        const postHash = payloadFingerprint(postMessages);
        const recorded = entry.data?.postMessagesHash;
        const postOk = postHash === recorded;
        result.checks.push({ seq: entry.seq, kind: 'compaction-post', ok: postOk });
        if (!postOk) fail(`compaction snapshot mismatch at seq=${entry.seq}`, { seq: entry.seq });
      } catch (err) {
        fail(`compaction check failed at seq=${entry.seq}: ${err.message}`, { seq: entry.seq });
      }
    }
  }
  // a seal must be the final event: nothing may follow it (also rejects a second seal)
  const sealIndex = entries.findIndex((e) => e?.type === 'session/seal');
  if (sealIndex !== -1 && sealIndex !== entries.length - 1) {
    fail(`events after session/seal at index ${sealIndex}`, { seq: entries[sealIndex].seq });
  }
  // final hash if a seal event recorded one
  const seal = entries.find((e) => e && e.type === 'session/seal');
  if (seal?.data?.finalDerivedHash) {
    try {
      const actual = payloadFingerprint(deriveMessages(entries.slice(0, entries.indexOf(seal) + 1), options));
      const ok = actual === seal.data.finalDerivedHash;
      result.checks.push({ seq: seal.seq, kind: 'final', ok });
      if (!ok) fail('final derived hash mismatch', { seq: seal.seq });
    } catch (err) {
      fail(`final derive failed: ${err.message}`);
    }
  }
  return result;
}
