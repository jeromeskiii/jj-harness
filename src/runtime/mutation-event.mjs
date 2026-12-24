// jj-harness emits MutationEvent only. DesignReport stays in the subsystem.
export function lastWriteSha(session, path) {
  if (!path) return null;
  const writes = session.find('fs/write').filter((event) => event.data?.path === path);
  return writes.at(-1)?.data?.sha256 ?? null;
}

export function buildMutationEvent({ session, tool, path = null, sha256 = null } = {}) {
  const turn = session.lastOfType('turn/begin')?.data?.turn ?? 1;
  const sessionId = session.header?.sessionId;
  const fileSha = sha256 ?? lastWriteSha(session, path);
  const files = path ? [{ path, sha256: fileSha, tool: tool ?? null }] : [];
  return {
    taskId: `${sessionId}:${turn}`,
    harness: 'jj-harness',
    rev: fileSha ?? sessionId,
    files,
    routes: [],
  };
}
