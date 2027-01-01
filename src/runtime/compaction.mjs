// P2: Compaction subsystem with a policy, payload snapshots, pinned files, pending pairs and
// a running model-written summary. Never called mid-turn by the loop except forced overflow once.
// Two stages: tool-result elision (no model call) before model summarization.
import {
  payloadFingerprint,
  estimateTokens,
} from '../session/derive.mjs';
import { hashValue } from '../session/canonical.mjs';
import { omitAttachmentPayloads } from './attachments.mjs';
import {
  buildSummaryRequest,
  collectFileOps,
  computeFileLists,
  formatFileOperations,
} from './compaction-format.mjs';

export const CLEARED_TOOL_RESULT = '[Old tool result content cleared]';

function stripImagePayloads(message) {
  if (message?.role !== 'user' || !Array.isArray(message.attachments) || message.attachments.length === 0) {
    return message;
  }
  if (message.attachments.every((a) => a?.omitted || typeof a?.data !== 'string')) return message;
  return { ...message, attachments: omitAttachmentPayloads(message.attachments) };
}

function isPinnedMessage(m) {
  return (
    m.role === 'user' &&
    typeof m.content === 'string' &&
    (m.content.startsWith('<pinned_file') || m.content.startsWith('<repo_instructions') || m.content.startsWith('<memory'))
  );
}

function isTurnStart(m) {
  if (m.role !== 'user' || typeof m.content !== 'string') return false;
  return !(
    m.content.startsWith('<context_delta>') ||
    m.content.startsWith('<pinned_file') ||
    m.content.startsWith('<repo_instructions') ||
    m.content.startsWith('<memory') ||
    m.content.startsWith('<compaction_summary>')
  );
}

// Group messages at API-round boundaries: a new segment starts at a user turn, or at an
// assistant message that follows an earlier assistant round (tool loop). The first assistant
// reply stays with its user turn, so multi-turn semantics hold, while a single-prompt agentic
// run is split into droppable rounds instead of one giant turn.
function splitSegments(messages) {
  const segments = [];
  let current = [];
  let hasAssistant = false;
  messages.forEach((m, i) => {
    if (i === 0 && m.role === 'system') return;
    if (current.length > 0 && (isTurnStart(m) || (m.role === 'assistant' && hasAssistant))) {
      segments.push(current);
      current = [];
      hasAssistant = false;
    }
    if (m.role === 'assistant') hasAssistant = true;
    current.push(i);
  });
  if (current.length > 0) segments.push(current);
  return segments;
}

// Indices compacted away from the verbatim payload: pinned files, open tool pairs and the
// most recent segments are always kept as-is.
function retainedIndices(messages, recentTurns) {
  const segments = splitSegments(messages);
  const keep = new Set();
  messages.forEach((m, i) => {
    if (isPinnedMessage(m)) keep.add(i);
  });
  for (const i of openPairIndices(messages)) keep.add(i);
  for (const seg of segments.slice(-recentTurns)) for (const i of seg) keep.add(i);
  keep.delete(0);
  return { keep, segments };
}

function openPairIndices(messages) {
  const callIds = new Set();
  const resultIds = new Set();
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.toolCalls)) {
      for (const t of m.toolCalls) callIds.add(t.id);
    }
    if (m.role === 'tool') resultIds.add(m.toolCallId);
  }
  const pending = new Set([...callIds].filter((id) => !resultIds.has(id)));
  const keep = new Set();
  if (pending.size === 0) return keep;
  const keptCallIds = new Set();
  messages.forEach((m, i) => {
    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.some((t) => pending.has(t.id))) {
      keep.add(i);
      for (const t of m.toolCalls) keptCallIds.add(t.id);
    }
  });
  messages.forEach((m, i) => {
    if (m.role === 'tool' && keptCallIds.has(m.toolCallId)) keep.add(i);
  });
  return keep;
}

function fallbackSummary(dropped, previousSummary) {
  const lastAssistant = [...dropped].reverse().find((m) => m.role === 'assistant' && m.content);
  const snippet = lastAssistant ? lastAssistant.content.slice(0, 120).replace(/\s+/g, ' ') : '';
  const head = previousSummary ? `${previousSummary} ` : '';
  return `${head}[local summary] compressed ${dropped.length} messages${snippet ? `; last: ${snippet}` : ''}`;
}

export class CompactionSubsystem {
  constructor({ config, session, llm }) {
    this.config = config;
    this.session = session;
    this.llm = llm;
    const last = session.lastOfType?.('compaction');
    this.runningSummary = last?.data?.runningSummary ?? null;
  }

  shouldCompact({ messages, force = false }) {
    if (force) return true;
    const threshold = this.config.contextWindow - this.config.compactionMargin;
    return estimateTokens(messages) > threshold;
  }

  // Cheap stage: clear tool result payloads outside the retained segments to a fixed placeholder.
  // Message structure and tool_use/tool_result pairing are preserved; no model call is made.
  microcompact({ messages, trigger = 'threshold', turn, step, atTurnBoundary = false }) {
    const recentTurns = Math.max(1, this.config.recentTurns ?? 2);
    const { keep, segments } = retainedIndices(messages, recentTurns);
    let elidedCount = 0;
    const elidedCallIds = [];
    const postMessages = messages.map((m, i) => {
      if (i === 0 && m.role === 'system') return m;
      if (keep.has(i)) return m;
      if (m.role === 'user' && Array.isArray(m.attachments) && m.attachments.some((a) => typeof a?.data === 'string' && a.data)) {
        elidedCount++;
        return stripImagePayloads(m);
      }
      if (m.role !== 'tool' || m.content === CLEARED_TOOL_RESULT) return m;
      elidedCount++;
      if (m.toolCallId !== undefined) elidedCallIds.push(m.toolCallId);
      return { ...m, content: CLEARED_TOOL_RESULT };
    });
    if (elidedCount === 0) {
      return { compacted: false, mode: 'elide', elided: 0, reason: 'no_elidable_tool_results' };
    }
    const tokensBefore = estimateTokens(messages);
    const tokensAfter = estimateTokens(postMessages);
    const event = this.session.append('compaction', {
      mode: 'elide',
      summary: null,
      runningSummary: this.runningSummary,
      trigger,
      turn,
      step,
      atTurnBoundary,
      droppedCount: 0,
      retainedCount: postMessages.length,
      elidedCount,
      elidedCallIds,
      pinnedRetained: messages.filter((m) => isPinnedMessage(m)).length,
      recentTurnsKept: Math.min(recentTurns, segments.length),
      preMessagesHash: payloadFingerprint(messages),
      postMessagesHash: payloadFingerprint(postMessages),
      postMessages,
      tokensBefore,
      tokensAfter,
    });
    return {
      compacted: true,
      mode: 'elide',
      event,
      postMessages,
      postMessagesHash: event.data.postMessagesHash,
      tokensBefore,
      tokensAfter,
      elided: elidedCount,
      elidedCallIds,
    };
  }

  async compact({ messages, trigger = 'threshold', turn, step, atTurnBoundary = false, signal }) {
    const recentTurns = Math.max(1, this.config.recentTurns ?? 2);
    const { keep, segments } = retainedIndices(messages, recentTurns);

    const dropped = [];
    const retained = [];
    messages.forEach((m, i) => {
      if (i === 0 && m.role === 'system') return;
      if (keep.has(i)) retained.push({ i, m });
      else dropped.push(stripImagePayloads(m));
    });

    if (dropped.length === 0) {
      return { compacted: false, reason: 'nothing_droppable' };
    }

    const summaryRequest = buildSummaryRequest({ messages: dropped, previousSummary: this.runningSummary });
    const fileOps = collectFileOps({ messages, events: this.session.events ?? [] });
    const { readFiles, modifiedFiles } = computeFileLists(fileOps);
    const summarizeRequest = {
      kind: 'summarize',
      messages: dropped,
      previousSummary: this.runningSummary,
      system: summaryRequest.system,
      prompt: summaryRequest.prompt,
      summaryFormat: summaryRequest.kind,
      requestHash: hashValue({ kind: 'summarize', version: 2, prompt: summaryRequest.prompt }),
    };
    let summary;
    if (typeof this.llm?.summarize === 'function') {
      summary = await this.llm.summarize({ ...summarizeRequest, signal });
    }
    if (!summary || typeof summary !== 'string') {
      summary = fallbackSummary(dropped, this.runningSummary);
    }
    this.runningSummary = summary;

    const filesBlock = formatFileOperations(readFiles, modifiedFiles);
    const summaryMessage = {
      role: 'user',
      content: `<compaction_summary>\n${summary}${filesBlock}\n</compaction_summary>`,
    };
    const system = messages[0]?.role === 'system' ? [messages[0]] : [];
    const finalPost = [...system, summaryMessage, ...retained.map((r) => r.m)];

    const event = this.session.append('compaction', {
      mode: 'summarize',
      summary,
      runningSummary: this.runningSummary,
      trigger,
      turn,
      step,
      atTurnBoundary,
      droppedCount: dropped.length,
      retainedCount: retained.length,
      pinnedRetained: retained.filter((r) => isPinnedMessage(r.m)).length,
      recentTurnsKept: Math.min(recentTurns, segments.length),
      summaryFormat: summaryRequest.kind,
      serializedChars: summaryRequest.serializedChars,
      toolResultsTruncated: summaryRequest.toolResultsTruncated,
      readFiles,
      modifiedFiles,
      preMessagesHash: payloadFingerprint(messages),
      postMessagesHash: payloadFingerprint(finalPost),
      postMessages: finalPost,
      tokensBefore: estimateTokens(messages),
      tokensAfter: estimateTokens(finalPost),
      droppedMessageKinds: dropped.map((m) => m.role),
    });
    return {
      compacted: true,
      event,
      summary,
      postMessages: finalPost,
      postMessagesHash: event.data.postMessagesHash,
      tokensBefore: event.data.tokensBefore,
      tokensAfter: event.data.tokensAfter,
    };
  }
}
