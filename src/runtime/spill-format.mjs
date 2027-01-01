// A spilled tool result must stay readable by the model: fs_read pages by line and its
// own result is capped again, so canonical JSON on one line would hide everything past
// the first page. Strings keep their real newlines and long lines are hard-wrapped.

function wrapLine(line, maxBytes) {
  if (Buffer.byteLength(line) <= maxBytes) return [line];
  const parts = [];
  let part = '';
  let bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > maxBytes) {
      parts.push(part);
      part = '';
      bytes = 0;
    }
    part += ch;
    bytes += size;
  }
  parts.push(part);
  return parts;
}

function render(value, path, out) {
  if (typeof value === 'string') {
    out.push(`--- ${path || 'result'} ---`, value);
    return;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length > 0) {
      for (const [key, child] of entries) render(child, path ? `${path}.${key}` : key, out);
      return;
    }
  }
  out.push(`${path || 'result'}: ${JSON.stringify(value)}`);
}

// Takes the already-redacted canonical JSON so that no unredacted value can reach disk.
export function formatSpill(redactedJson, maxLineBytes) {
  let sections;
  try {
    sections = [];
    render(JSON.parse(redactedJson), '', sections);
  } catch {
    sections = [redactedJson];
  }
  return sections
    .join('\n')
    .split('\n')
    .flatMap((line) => wrapLine(line, maxLineBytes))
    .join('\n');
}
