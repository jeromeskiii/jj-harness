// P2: Compaction subsystem with a policy, payload snapshots, pinned files, pending pairs and
// a running model-written summary. Never called mid-turn by the loop except forced overflow once.
import {
  payloadFingerprint,
  estimateTokens,
} from '../session/derive.mjs';
import { hashValue } from '../session/canonical.mjs';

function isPinnedMessage(m) {
  return m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('<pinned_file');
}

function isTurnStart(m) {
  if (m.role !== 'user' || typeof m.content !== 'string') return false;
  return !(
    m.content.startsWith('<context_delta>') ||
    m.content.startsWith('<pinned_file') ||
    m.content.startsWith('<compaction_summary>')
  );
}

function splitSegments(messages) {
  const segments = [];
  let current = [];
  messages.forEach((m, i) => {
    if (i === 0 && m.role === 'system') return;
    if (isTurnStart(m) && current.length > 0) {
      segments.push(current);
      current = [];
    }
    current.push(i);
  });
  if (current.length > 0) segments.push(current);
  return segments;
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

  async compact({ messages, trigger = 'threshold', turn, step, atTurnBoundary = false, signal }) {
    const recentTurns = Math.max(1, this.config.recentTurns ?? 2);
    const segments = splitSegments(messages);
    const keep = new Set();
    // pinned files are always retained verbatim
    messages.forEach((m, i) => {
      if (isPinnedMessage(m)) keep.add(i);
    });
    // all open tool_use/tool_result pairs are never compacted across a pending call
    for (const i of openPairIndices(messages)) keep.add(i);
    // recent turns verbatim
    for (const seg of segments.slice(-recentTurns)) for (const i of seg) keep.add(i);
    keep.delete(0);

    const dropped = [];
    const retained = [];
    messages.forEach((m, i) => {
      if (i === 0 && m.role === 'system') return;
      if (keep.has(i)) retained.push({ i, m });
      else dropped.push(m);
    });

    if (dropped.length === 0) {
      return { compacted: false, reason: 'nothing_droppable' };
    }

    const summarizeRequest = {
      kind: 'summarize',
      messages: dropped,
      previousSummary: this.runningSummary,
      requestHash: hashValue({ kind: 'summarize', previousSummary: this.runningSummary, messages: dropped }),
    };
    let summary;
    if (typeof this.llm?.summarize === 'function') {
      summary = await this.llm.summarize({ ...summarizeRequest, signal });
    }
    if (!summary || typeof summary !== 'string') {
      summary = fallbackSummary(dropped, this.runningSummary);
    }
    this.runningSummary = summary;

    const summaryMessage = {
      role: 'user',
      content: `<compaction_summary>\n${summary}\n</compaction_summary>`,
    };
    const system = messages[0]?.role === 'system' ? [messages[0]] : [];
    const finalPost = [...system, summaryMessage, ...retained.map((r) => r.m)];

    const event = this.session.append('compaction', {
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
