// Narrow jj-harness adapter: emit MutationEvent only. Never emit DesignReport.
// jj-harness has no product route table, so routes stay empty.
export function mutationFromJjSession({
  sessionId,
  turn = 1,
  rev,
  events = [],
} = {}) {
  const files = [];
  const seen = new Set();
  for (const event of events) {
    const path = event?.data?.path;
    if (!path || seen.has(path)) continue;
    if (event.type === 'fs/write' || event.type === 'worktree/mutation') {
      seen.add(path);
      files.push({
        path,
        sha256: event.data.sha256 ?? null,
        tool: event.data.tool ?? null,
      });
    }
  }
  return {
    taskId: `${sessionId}:${turn}`,
    harness: 'jj-harness',
    rev: rev ?? sessionId,
    files,
    routes: [],
  };
}
