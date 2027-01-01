// Glyph sets. Components ask for names, never literals, so ASCII fallback is one table swap.

const UNICODE = {
  borders: {
    rounded: { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│', ml: '├', mr: '┤' },
    square: { tl: '┌', tr: '┐', bl: '└', br: '┘', h: '─', v: '│', ml: '├', mr: '┤' },
    heavy: { tl: '┏', tr: '┓', bl: '┗', br: '┛', h: '━', v: '┃', ml: '┣', mr: '┫' },
  },
  dotOn: { dots: '●', squares: '■' },
  dotOff: { dots: '○', squares: '□' },
  connector: '─',
  arrow: '▶',
  gauge: { thin: ['▰', '▱'], block: ['▮', '▯'] },
  halo: '░',
  hazard: '/',
  rule: '─',
  barcode: '▌▌▐▌▐▐▌▌▐▌▐▌▌',
  kanji: '未来',
  phases: ['○', '◐', '◑'],
  sep: '│',
  dot: '●',
  prompt: '$',
  ellipsis: '…',
};

const BORDER_ASCII = { tl: '+', tr: '+', bl: '+', br: '+', h: '-', v: '|', ml: '+', mr: '+' };
const ASCII = {
  borders: {
    rounded: BORDER_ASCII,
    square: BORDER_ASCII,
    heavy: { tl: '#', tr: '#', bl: '#', br: '#', h: '=', v: '#', ml: '#', mr: '#' },
  },
  dotOn: { dots: '*', squares: '#' },
  dotOff: { dots: 'o', squares: '.' },
  connector: '-',
  arrow: '>',
  gauge: { thin: ['#', '-'], block: ['#', '.'] },
  halo: '',
  hazard: '/',
  rule: '-',
  barcode: '| || ||| | || |',
  kanji: 'MIRAI',
  phases: ['o', '0', 'O'],
  sep: '|',
  dot: '*',
  prompt: '$',
  ellipsis: '...',
};

export function glyphsFor(caps) {
  const g = caps.unicode ? UNICODE : ASCII;
  return { ...g, pillEdges: caps.nerd ? ['\ue0b6', '\ue0b4'] : caps.unicode ? ['▐', '▌'] : ['', ''] };
}
