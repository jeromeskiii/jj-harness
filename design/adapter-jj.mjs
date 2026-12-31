// Narrow jj-harness consumer: read emitted MutationEvent. Never emit DesignReport.
// jj-harness has no product route table, so routes stay empty.
export function mutationFromJjSession({
  sessionId,
  turn = 1,
  rev,
  events = [],
} = {}) {
  const emitted = events.filter((event) => event.type === 'mutation').map((event) => event.data);
  if (emitted.length) return emitted.at(-1);

  const files = new Map();
  for (const event of events) {
    const path = event?.data?.path;
    if (!path) continue;
    if (event.type === 'fs/write' || event.type === 'worktree/mutation') {
      const previous = files.get(path);
      files.set(path, {
        path,
        sha256: event.data.sha256 ?? previous?.sha256 ?? null,
        tool: event.data.tool ?? previous?.tool ?? null,
      });
    }
  }
  return {
    taskId: `${sessionId}:${turn}`,
    harness: 'jj-harness',
    rev: rev ?? sessionId,
    files: [...files.values()],
    routes: [],
  };
}

export function mutationEventsFromJjSession(events = []) {
  return events.filter((event) => event.type === 'mutation').map((event) => event.data);
}
