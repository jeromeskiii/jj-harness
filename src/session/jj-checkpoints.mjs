// jj-native loop: per-mutation checkpoints are derived from the session log, never held only in memory,
// so resume, replay and the jj_undo tool all see the same "pending mutations" stack.

/**
 * Checkpoints (op ids captured *before* a mutating tool call) that have not been undone or verified.
 * Oldest first. Restoring to a checkpoint undoes its mutation and every later one.
 */
export function pendingCheckpoints(events) {
  let stack = [];
  for (const entry of events) {
    const d = entry.data ?? {};
    if (entry.type === 'jj/checkpoint') {
      // Same op id as the top means the previous mutation changed nothing: keep the earliest.
      if (stack.at(-1)?.opId !== d.opId) {
        stack.push({ opId: d.opId, toolCallId: d.toolCallId, tool: d.tool, seq: entry.seq });
      }
    } else if (entry.type === 'jj/checkpoint_restored' || (entry.type === 'jj/rollback' && d.ok)) {
      const index = stack.findIndex((cp) => cp.opId === d.opId);
      if (index >= 0) stack = stack.slice(0, index);
    } else if (entry.type === 'verify/result' && d.ok) {
      // A passing verification makes everything before it a known-good state.
      stack = [];
    }
  }
  return stack;
}

export function lastCheckpoint(events) {
  return pendingCheckpoints(events).at(-1) ?? null;
}
