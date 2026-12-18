// K2: Crash-safe tool pairing. On recovery synthesize aborted tool_result for every dangling call.
import { canonicalJson } from './canonical.mjs';

export function findDanglingToolCalls(entries) {
  const calls = new Map();
  const order = [];
  for (const entry of entries.slice(1)) {
    if (entry.type === 'llm/stream') {
      const toolCalls = entry.data?.assistant?.toolCalls ?? [];
      for (const call of toolCalls) {
        if (!calls.has(call.id)) {
          calls.set(call.id, { id: call.id, name: call.name, streamSeq: entry.seq, called: false, hasResult: false });
          order.push(call.id);
        }
      }
    } else if (entry.type === 'tool/call') {
      const id = entry.data.toolCallId;
      if (!calls.has(id)) {
        calls.set(id, { id, name: entry.data.name, streamSeq: null, called: true, hasResult: false });
        order.push(id);
      } else {
        calls.get(id).called = true;
      }
    } else if (entry.type === 'tool/result') {
      const rec = calls.get(entry.data.toolCallId);
      if (rec) rec.hasResult = true;
    }
  }
  return order.map((id) => calls.get(id)).filter((c) => !c.hasResult);
}

// Append synthetic aborted results to the session log. Returns the synthesized events.
export function repairToolPairing(session) {
  const dangling = findDanglingToolCalls(session.entries());
  if (dangling.length === 0) return [];
  session.append('session/recovered', { synthesizedFor: dangling.map((d) => d.id) });
  const synthesized = [];
  for (const call of dangling) {
    const payload = {
      ok: false,
      error: {
        code: 'TOOL_ABORTED',
        message: 'Tool call was interrupted before completion (crash recovery). Treat its effect as unknown.',
        toolCallId: call.id,
        tool: call.name,
      },
      aborted: true,
      synthesized: true,
    };
    const event = session.append('tool/result', {
      toolCallId: call.id,
      name: call.name,
      content: canonicalJson(payload),
      isError: true,
      aborted: true,
      synthesized: true,
      meta: { crashRepair: true },
      ui: { summary: `${call.name}: aborted (synthesized on recovery)`, synthesized: true },
    });
    synthesized.push(event);
  }
  return synthesized;
}
