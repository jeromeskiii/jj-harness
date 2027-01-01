// Structured compaction transcript and summary prompts.
// Native adaptation of pi's compaction prompts (SUMMARIZATION_PROMPT / UPDATE_SUMMARIZATION_PROMPT)
// and conversation serializer (serializeConversation, truncateForSummary, file-op tracking) from
// packages/coding-agent/src/core/compaction/{compaction.ts,utils.ts} (MIT, (c) earendil-works).

export const TOOL_RESULT_MAX_CHARS = 2000;

export const SUMMARY_SYSTEM_PROMPT =
  'You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.';

const SUMMARY_FORMAT = `Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

export const CREATE_SUMMARY_INSTRUCTIONS = `Create a structured context checkpoint summary that another LLM will use to continue the work.

${SUMMARY_FORMAT}`;

export const UPDATE_SUMMARY_INSTRUCTIONS = `Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

${SUMMARY_FORMAT}`;

export function truncateForSummary(text, maxChars = TOOL_RESULT_MAX_CHARS) {
  const value = String(text ?? '');
  if (value.length <= maxChars) return { text: value, truncated: false };
  const omitted = value.length - maxChars;
  return {
    text: `${value.slice(0, maxChars)}\n\n[... ${omitted} more characters truncated]`,
    truncated: true,
  };
}

function formatArgs(argsRaw) {
  if (typeof argsRaw !== 'string' || argsRaw.trim() === '') return '';
  try {
    const parsed = JSON.parse(argsRaw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return argsRaw;
    return Object.entries(parsed)
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .join(', ');
  } catch {
    return argsRaw;
  }
}

function attachmentLabel(a) {
  if (!a) return null;
  if (a.omitted) return '[image attachment omitted]';
  const name = a.name ? `${a.name} ` : '';
  const bytes = typeof a.bytes === 'number' ? `${a.bytes} bytes` : 'unknown size';
  return `[image attachment: ${name}${a.mime ?? 'unknown'} ${bytes}]`;
}

// Serialize derived messages to plain text so the summarizer reads a transcript instead of
// being tempted to continue a JSON conversation. Thinking blocks are omitted on purpose.
export function serializeMessages(messages, { maxToolResultChars = TOOL_RESULT_MAX_CHARS } = {}) {
  const parts = [];
  let truncatedToolResults = 0;
  for (const m of messages ?? []) {
    if (!m) continue;
    if (m.role === 'user') {
      const text = String(m.content ?? '');
      if (text) parts.push(`[User]: ${text}`);
      for (const attachment of m.attachments ?? []) {
        const label = attachmentLabel(attachment);
        if (label) parts.push(`[User attachment]: ${label}`);
      }
    } else if (m.role === 'assistant') {
      if (m.content) parts.push(`[Assistant]: ${m.content}`);
      const calls = (m.toolCalls ?? []).map((t) => {
        const args = formatArgs(t.argsRaw);
        return `${t.name}(${args})`;
      });
      if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join('; ')}`);
    } else if (m.role === 'tool') {
      const raw = String(m.content ?? '');
      if (!raw) continue;
      const { text, truncated } = truncateForSummary(raw, maxToolResultChars);
      if (truncated) truncatedToolResults++;
      const tag = m.isError ? `Tool result (${m.name ?? 'tool'}, error)` : `Tool result (${m.name ?? 'tool'})`;
      parts.push(`[${tag}]: ${text}`);
    } else if (m.role === 'system') {
      const text = String(m.content ?? '');
      if (text) parts.push(`[System]: ${text}`);
    }
  }
  return { text: parts.join('\n\n'), truncatedToolResults };
}

// Builds the deterministic summarize request payload: prompt text, system prompt and format kind.
export function buildSummaryRequest({ messages, previousSummary = null, maxToolResultChars = TOOL_RESULT_MAX_CHARS } = {}) {
  const hasPrevious = typeof previousSummary === 'string' && previousSummary.trim() !== '';
  const conversation = serializeMessages(messages, { maxToolResultChars });
  const instructions = hasPrevious ? UPDATE_SUMMARY_INSTRUCTIONS : CREATE_SUMMARY_INSTRUCTIONS;
  const previousBlock = hasPrevious ? `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n` : '';
  const lead = hasPrevious
    ? 'The conversation below contains NEW messages to incorporate into the existing summary provided in <previous-summary> tags.'
    : 'The conversation below is a conversation to summarize.';
  const prompt = `${previousBlock}${lead}\n\n# Conversation\n${conversation.text}\n\n# Instructions\n${instructions}`;
  return {
    kind: hasPrevious ? 'update' : 'create',
    system: SUMMARY_SYSTEM_PROMPT,
    prompt,
    serializedChars: conversation.text.length,
    toolResultsTruncated: conversation.truncatedToolResults,
  };
}

function addFileOp(name, argsRaw, ops) {
  if (!name || typeof argsRaw !== 'string' || !argsRaw.trim()) return;
  let args;
  try {
    args = JSON.parse(argsRaw);
  } catch {
    return;
  }
  const path = typeof args?.path === 'string' && args.path ? args.path : null;
  if (!path) return;
  if (name === 'fs_read') ops.read.add(path);
  else if (name === 'fs_write') ops.written.add(path);
  else if (name === 'fs_edit') ops.edited.add(path);
}

// Cumulative file operations across the whole session: recorded tool/call events plus any
// assistant tool calls surfaced in (possibly forked) derived messages. Sets are idempotent,
// so already-compacted history stays represented after later compactions.
export function collectFileOps({ messages = [], events = [] } = {}) {
  const ops = { read: new Set(), written: new Set(), edited: new Set() };
  for (const entry of events ?? []) {
    if (entry?.type === 'tool/call') addFileOp(entry.data?.name, entry.data?.argsRaw, ops);
  }
  for (const m of messages ?? []) {
    if (m?.role !== 'assistant') continue;
    for (const t of m.toolCalls ?? []) addFileOp(t?.name, t?.argsRaw, ops);
  }
  return ops;
}

export function computeFileLists(fileOps) {
  const modified = new Set([...(fileOps?.edited ?? []), ...(fileOps?.written ?? [])]);
  const readOnly = [...(fileOps?.read ?? [])].filter((f) => !modified.has(f)).sort();
  const modifiedFiles = [...modified].sort();
  return { readFiles: readOnly, modifiedFiles };
}

export function formatFileOperations(readFiles = [], modifiedFiles = []) {
  const sections = [];
  if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join('\n')}\n</read-files>`);
  if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${modifiedFiles.join('\n')}\n</modified-files>`);
  if (sections.length === 0) return '';
  return `\n\n${sections.join('\n\n')}`;
}
