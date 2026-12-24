// Routes are adapter-resolved. Never invent a route table for jj-harness.
export function resolveRoutes({ routes, resolveRoute } = {}) {
  if (!Array.isArray(routes) || routes.length === 0) {
    return {
      ok: false,
      resolved: [],
      unresolved: ['(none)'],
      error: {
        stage: 'route-resolution',
        message: 'no adapter-resolved routes',
      },
    };
  }
  if (typeof resolveRoute !== 'function') {
    return {
      ok: false,
      resolved: [],
      unresolved: [...routes],
      error: {
        stage: 'route-resolution',
        message: 'route resolver missing',
        route: routes[0],
      },
    };
  }
  const resolved = [];
  const unresolved = [];
  for (const route of routes) {
    const target = resolveRoute(route);
    if (!target) unresolved.push(route);
    else resolved.push({ route, target });
  }
  if (unresolved.length) {
    return {
      ok: false,
      resolved,
      unresolved,
      error: {
        stage: 'route-resolution',
        message: `unresolved route: ${unresolved[0]}`,
        route: unresolved[0],
      },
    };
  }
  return { ok: true, resolved, unresolved: [], error: undefined };
}
