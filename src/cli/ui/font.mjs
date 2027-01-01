// Two-row heavy block font for display headings and big step numerals (unicode only).
const F = {
  A: ['▄▀█', '█▀█'], B: ['█▄▄', '█▄█'], C: ['█▀▀', '█▄▄'], D: ['█▀▄', '█▄▀'], E: ['█▀▀', '██▄'],
  F: ['█▀▀', '█▀ '], G: ['█▀▀', '█▄█'], H: ['█ █', '█▀█'], I: ['█', '█'], J: ['  █', '█▄█'],
  K: ['█▄▀', '█ █'], L: ['█  ', '█▄▄'], M: ['█▀▄▀█', '█ ▀ █'], N: ['█▄ █', '█ ▀█'], O: ['█▀█', '█▄█'],
  P: ['█▀█', '█▀▀'], Q: ['█▀█', '▀▀█'], R: ['█▀█', '█▀▄'], S: ['█▀▀', '▄▄█'], T: ['▀█▀', ' █ '],
  U: ['█ █', '█▄█'], V: ['█ █', '▀▄▀'], W: ['█   █', '▀▄▀▄▀'], X: ['▀▄▀', '█ █'], Y: ['█▄█', ' █ '],
  Z: ['▀▀█', '█▄▄'],
  0: ['█▀█', '█▄█'], 1: ['▄█', ' █'], 2: ['▀▀█', '█▄▄'], 3: ['▀▀█', '▄▄█'], 4: ['█ █', '▀▀█'],
  5: ['█▀▀', '▄▄█'], 6: ['█▀▀', '█▄█'], 7: ['▀▀█', '  █'], 8: ['█▀█', '█▀█'], 9: ['█▀█', '▀▀█'],
  ' ': ['  ', '  '], '-': ['▄▄', '  '], '.': [' ', '▄'], ':': ['▄', '▀'], '/': ['  ▄▀', '▄▀  '], '!': ['█', '▄'],
};

// Returns two equal-width rows, or null when any character has no glyph (caller falls back to plain text).
export function bigText(text) {
  const rows = ['', ''];
  const chars = [...String(text).toUpperCase()];
  for (let i = 0; i < chars.length; i++) {
    const g = F[chars[i]];
    if (!g) return null;
    const w = Math.max(...g.map((r) => r.length));
    for (let r = 0; r < 2; r++) rows[r] += g[r].padEnd(w) + (i < chars.length - 1 ? ' ' : '');
  }
  return rows;
}
