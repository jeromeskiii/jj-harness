// Semantic frame rows may carry segments; legacy text roles are decoded only at this boundary.
import { createRenderer } from './components.mjs';
import { stripAnsi } from './ansi.mjs';
const roles = { 31: 'bad', 32: 'good', 33: 'warn', 35: 'accent', 36: 'info', 2: 'text_muted' };

export function themedFrame(theme, caps, lines) {
  const { core } = createRenderer(theme, caps);
  const legacy = line => {
    if (caps.color === 'none') return stripAnsi(line);
    let codes = [];
    return line.split(/(\x1b\[[0-9;]*m)/).map(part => {
      if (part.startsWith('\x1b[')) {
        codes = part.slice(2,-1).split(';').map(Number);
        return '';
      }
      const selected = codes.includes(7);
      const fg = selected ? undefined : codes.map(code => roles[code]).find(Boolean) ?? 'text';
      return core.paintSeg({ t: part, fg, bold: codes.includes(1) }, selected ? 'accent' : 'bg');
    }).join('');
  };
  return lines.map(line => Array.isArray(line) ? line.map(seg => {
    if ('legacy' in seg) return legacy(seg.legacy);
    return core.paintSeg(seg);
  }).join('') : legacy(line));
}
