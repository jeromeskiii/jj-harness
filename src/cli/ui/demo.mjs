// The demo screen: one code path, any theme. `renderDemo` returns lines; the caller prints them.
import { createRenderer } from './components.mjs';

const STEPS = [
  { title: 'start', cmd: 'git bisect start', description: 'Begin a bisect session. The tool will binary-search your history.' },
  { title: 'bad', cmd: 'git bisect bad', description: 'Mark the current commit as broken. This is the top of the search range.' },
  { title: 'good', cmd: 'git bisect good <commit>', description: 'Mark a commit you know worked. The range is now between good and bad.' },
  { title: 'test', cmd: 'git bisect run npm test', description: 'Let the test command classify each midpoint automatically.' },
  { title: 'report', cmd: 'git bisect log', description: 'Print the decisions so far, ready to paste into an issue.' },
  { title: 'reset', cmd: 'git bisect reset', description: 'Leave bisect mode and return to where you started.' },
];

const NARROWING = [
  { label: '100', state: 'info' },
  { label: '50', state: 'good' },
  { label: '25', state: 'bad' },
  { label: '12', state: 'good' },
  { label: '6', state: 'bad' },
  { label: '3', state: 'good' },
  { label: 'FOUND!', state: 'good' },
];

const GAUGES = [
  { label: 'Commits left', value: 571, max: 1000, kind: 'accent' },
  { label: 'Tests passed', value: 5, max: 7, kind: 'good' },
  { label: 'Confidence', value: 88, max: 100, kind: 'info' },
  { label: 'Risk', value: 32, max: 100, kind: 'warn' },
];

// Rows already painted by a component and exactly `inner` columns wide go in a titled card unchanged.
const framed = (r, width, title, painted) =>
  r.core.box({ width, title: [{ t: title, bold: true }], rows: painted.map((pre) => ({ pre, segs: [] })) });

export function renderDemo(theme, caps, { version = '0.0.0', url = 'github.com/jeromeskiii/jj-harness' } = {}) {
  const r = createRenderer(theme, caps);
  const W = caps.width;
  const lines = [];
  const gap = () => lines.push(r.core.blank(W));

  lines.push(...r.banner({ title: 'Bisect Demo', subtitle: 'Find the commit that broke it, in O(log n) tests.', tag: `v${version}`, width: W }));
  gap();

  // Steps: two columns on wide terminals, one below 70 columns. Cards in a row share one height.
  const cols = caps.compact ? 1 : 2;
  const gutter = 2;
  const cw = Math.floor((W - gutter * (cols - 1)) / cols);
  const build = (s, i, minRows) => r.step({ n: i + 1, ...s, variant: i % 2 ? 'alt' : 'default', width: cw, minRows });
  for (let i = 0; i < STEPS.length; i += cols) {
    const idx = STEPS.slice(i, i + cols).map((_, k) => i + k);
    const contentRows = Math.max(...idx.map((j) => build(STEPS[j], j, 0).length - 2));
    const blocks = idx.map((j) => build(STEPS[j], j, contentRows));
    lines.push(...(cols === 1 ? blocks[0] : r.core.columns(blocks, blocks.map(() => cw), gutter)));
    if (i + cols < STEPS.length) gap();
  }
  gap();

  const inner = r.core.innerWidth(W);
  lines.push(...framed(r, W, 'Search (+ good, x bad)', r.timeline({ nodes: NARROWING, width: inner })));
  gap();
  lines.push(...framed(r, W, 'Example metrics', r.gaugeRow({ gauges: GAUGES, width: inner })));
  gap();
  lines.push(...r.callout({ label: 'Tip', text: 'Each test halves the search space: 1,000 commits need at most 10 runs, 1,000,000 need 20.', width: W }));
  gap();
  lines.push(...r.statusBar({ left: 'jjh', center: `theme ${theme.name}`, right: url, width: W }));
  return r.screen(lines);
}
