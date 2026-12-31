// Session-scoped task checklist helpers (D1: persisted as append-only `todo/update` events).

export const TODO_STATUSES = Object.freeze(['pending', 'in_progress', 'completed', 'cancelled']);
export const MAX_TODO_ITEMS = 50;
export const MAX_TODO_CONTENT = 300;
export const MAX_TODO_ID = 64;

const STATUS_SET = new Set(TODO_STATUSES);

export function summarizeTodos(todos) {
  const counts = { total: 0, pending: 0, inProgress: 0, completed: 0, cancelled: 0 };
  if (!Array.isArray(todos)) return counts;
  for (const item of todos) {
    if (!item || typeof item !== 'object') continue;
    counts.total += 1;
    if (item.status === 'pending') counts.pending += 1;
    else if (item.status === 'in_progress') counts.inProgress += 1;
    else if (item.status === 'completed') counts.completed += 1;
    else if (item.status === 'cancelled') counts.cancelled += 1;
  }
  return counts;
}

export function normalizeTodos(rawItems) {
  if (!Array.isArray(rawItems)) {
    throw new Error('todos must be an array');
  }
  if (rawItems.length > MAX_TODO_ITEMS) {
    throw new Error(`todos must have at most ${MAX_TODO_ITEMS} items (got ${rawItems.length})`);
  }

  const seenIds = new Set();
  const explicitIds = new Set();
  for (const item of rawItems) {
    if (item && typeof item === 'object' && typeof item.id === 'string') {
      const trimmed = item.id.trim();
      if (trimmed) explicitIds.add(trimmed);
    }
  }

  let autoSeq = 1;
  const nextAutoId = () => {
    while (explicitIds.has(String(autoSeq)) || seenIds.has(String(autoSeq))) autoSeq += 1;
    const id = String(autoSeq);
    autoSeq += 1;
    return id;
  };

  const todos = [];
  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`todos[${i}] must be an object`);
    }
    if (typeof raw.content !== 'string') {
      throw new Error(`todos[${i}].content must be a string`);
    }
    const content = raw.content.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!content) {
      throw new Error(`todos[${i}].content must not be empty`);
    }
    if (content.length > MAX_TODO_CONTENT) {
      throw new Error(`todos[${i}].content must be at most ${MAX_TODO_CONTENT} chars`);
    }
    if (!STATUS_SET.has(raw.status)) {
      throw new Error(`todos[${i}].status must be one of ${TODO_STATUSES.join(', ')}`);
    }
    let id;
    if (raw.id !== undefined) {
      if (typeof raw.id !== 'string' || !raw.id.trim()) {
        throw new Error(`todos[${i}].id must be a non-empty string`);
      }
      id = raw.id.trim();
      if (id.length > MAX_TODO_ID) {
        throw new Error(`todos[${i}].id must be at most ${MAX_TODO_ID} chars`);
      }
    } else {
      id = nextAutoId();
    }
    if (seenIds.has(id)) {
      throw new Error(`duplicate todo id "${id}"`);
    }
    seenIds.add(id);
    todos.push({ id, content, status: raw.status });
  }

  return { todos, counts: summarizeTodos(todos) };
}

export function latestTodos(events) {
  if (!Array.isArray(events)) return [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type === 'todo/update' && Array.isArray(e.data?.todos)) {
      return e.data.todos.map((item) => ({
        id: String(item.id ?? ''),
        content: String(item.content ?? ''),
        status: String(item.status ?? 'pending'),
      }));
    }
  }
  return [];
}

export function formatTodoSummary(counts) {
  if (!counts || counts.total === 0) return 'cleared todos';
  const parts = [`todos: ${counts.completed}/${counts.total} done`];
  if (counts.inProgress > 0) parts.push(`${counts.inProgress} active`);
  if (counts.cancelled > 0) parts.push(`${counts.cancelled} cancelled`);
  return parts.join(' · ');
}

export function todoGlyph(status) {
  if (status === 'completed') return '✓';
  if (status === 'in_progress') return '▸';
  if (status === 'cancelled') return '⊘';
  return '☐';
}

export function formatTodoLines(todos) {
  if (!Array.isArray(todos) || todos.length === 0) return [];
  return todos.map((item) => `${todoGlyph(item.status)} ${item.content}`);
}
