// Snapshot tests: every component, in every bundled theme, in unicode / ascii / truecolor.
// Update intentionally with: UPDATE_SNAPSHOTS=1 node --test test/ui-components.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRenderer } from '../src/cli/ui/components.mjs';
import { cellWidth } from '../src/cli/ui/ansi.mjs';
import { discoverThemes } from '../src/cli/ui/theme.mjs';
import { renderDemo } from '../src/cli/ui/demo.mjs';

const SNAP_DIR = join(dirname(fileURLToPath(import.meta.url)), '__snapshots__', 'ui');
const { themes } = discoverThemes();
const W = 60;

const MODES = {
  'unicode / no color': { color: 'none', unicode: true },
  'ascii / no color': { color: 'none', unicode: false },
  'truecolor (ESC shown as ␛)': { color: 'truecolor', unicode: true },
};

const capsFor = (mode, width = W) => ({ ...MODES[mode], nerd: false, width, compact: width < 70, motion: false });

const NODES = [
  { label: '100', state: 'info' }, { label: '50', state: 'good' }, { label: '25', state: 'bad' },
  { label: '12', state: 'pending' }, { label: 'FOUND!', state: 'good' },
];

const COMPONENTS = {
  banner: (r) => r.banner({ title: 'Bisect', subtitle: 'Find the commit that broke it.', tag: 'v1', width: W }),
  card: (r) => [
    ...r.card({ title: 'Card', body: 'Default variant with wrapped body text that is long enough to wrap.', width: W }),
    ...r.card({ title: 'Alt', body: 'Alt variant.', variant: 'alt', width: W }),
    ...r.card({ title: 'Good', body: 'Good variant.', variant: 'good', width: W }),
    ...r.card({ title: 'Warn', body: 'Warn variant.', variant: 'warn', width: W }),
  ],
  'command-block': (r) => r.commandBlock({ cmd: 'git bisect good', args: ['<commit>', '!--bad', 'ok'], width: W }),
  step: (r) => r.step({ n: 3, title: 'good', cmd: 'git bisect good <commit>', description: 'Mark a commit as known good.', width: W }),
  timeline: (r) => r.timeline({ nodes: NODES, width: W }),
  gauge: (r) => r.gaugeRow({ gauges: [{ label: 'Commits left', value: 571, max: 1000 }, { label: 'Risk', value: 32, max: 100, kind: 'warn' }], width: W }),
  callout: (r) => r.callout({ text: 'Each test halves the search space.', width: W }),
  'status-bar': (r) => r.statusBar({ left: 'jjh', center: 'tagline', right: 'example.dev', width: W }),
  badge: (r) => ['default', 'good', 'info', 'pending', 'warn', 'bad'].map((k) => r.badge(k, k)),
  separator: (r) => r.separator({ width: W }),
};

const show = (lines) => lines.join('\n').replaceAll('\x1b', '␛');

function assertSnapshot(name, actual) {
  const file = join(SNAP_DIR, `${name}.txt`);
  if (process.env.UPDATE_SNAPSHOTS === '1') {
    mkdirSync(SNAP_DIR, { recursive: true });
    writeFileSync(file, actual);
    return;
  }
  assert.ok(existsSync(file), `missing snapshot ${file}; run with UPDATE_SNAPSHOTS=1 to create it`);
  assert.equal(actual, readFileSync(file, 'utf8'));
}

for (const [themeName, theme] of themes) {
  for (const [component, render] of Object.entries(COMPONENTS)) {
    test(`snapshot: ${component} in ${themeName}`, () => {
      const sections = [];
      for (const mode of Object.keys(MODES)) {
        const lines = render(createRenderer(theme, capsFor(mode)));
        if (component !== 'badge') {
          for (const line of lines) assert.equal(cellWidth(line), W, `${component}/${mode}: line is not ${W} columns: ${JSON.stringify(line)}`);
        }
        if (mode.startsWith('ascii')) assert.ok(!/[^\x20-\x7e\n]/.test(lines.join('\n')), `${component}: non-ASCII glyph in ascii mode`);
        sections.push(`== ${mode} ==\n${show(lines)}`);
      }
      assertSnapshot(`${themeName}.${component}`, sections.join('\n\n') + '\n');
    });
  }

  test(`demo screen in ${themeName}: same code path, width rules, snapshots`, () => {
    for (const [width, label] of [[100, 'wide'], [80, 'mid'], [60, 'narrow']]) {
      for (const mode of Object.keys(MODES)) {
        const lines = renderDemo(theme, capsFor(mode, width), { version: '0.0.0' });
        for (const line of lines) {
          // Plain output drops trailing blanks; painted output fills the full width with the theme background.
          if (mode.startsWith('truecolor')) assert.equal(cellWidth(line), width, `${themeName}/${label}/${mode}: ${JSON.stringify(line)}`);
          else assert.ok(cellWidth(line) <= width, `${themeName}/${label}/${mode}: ${JSON.stringify(line)}`);
        }
        if (mode.startsWith('ascii')) assert.ok(!/[^\x20-\x7e\n]/.test(lines.join('\n')));
      }
    }
    const plain = renderDemo(theme, capsFor('unicode / no color', 100), { version: '0.0.0' });
    const narrow = renderDemo(theme, capsFor('unicode / no color', 60), { version: '0.0.0' });
    assertSnapshot(`${themeName}.demo-100`, show(plain) + '\n');
    assertSnapshot(`${themeName}.demo-60`, show(narrow) + '\n');
    assertSnapshot(`${themeName}.demo-100-truecolor`, show(renderDemo(theme, capsFor('truecolor (ESC shown as ␛)', 100), { version: '0.0.0' })) + '\n');
    // Reflow: below 70 columns the step grid is one column (no two cards on a line).
    assert.ok(!narrow.some((l) => /1\]?.*start.*2\]?.*bad/i.test(l)));
    assert.ok(Math.max(...plain.map(cellWidth)) <= 100);
  });
}

test('components never reference raw colors: no hex or SGR literals outside ansi.mjs/theme files', () => {
  for (const f of ['components.mjs', 'render-core.mjs', 'demo.mjs', 'commands.mjs']) {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli', 'ui', f), 'utf8');
    assert.ok(!/#[0-9a-fA-F]{6}\b/.test(src), `${f} contains a hex color`);
    assert.ok(!/\\x1b\[/.test(src), `${f} contains a raw escape sequence`);
  }
});
