import test from 'node:test';
import assert from 'node:assert/strict';
import { renderDemo } from '../src/cli/ui/demo.mjs';
import { discoverThemes } from '../src/cli/ui/theme.mjs';
import { themedFrame } from '../src/cli/ui/frame.mjs';
import { cellWidth, stripAnsi, wrap } from '../src/cli/ui/ansi.mjs';
import { renderScreen, createView, displayWidth } from '../src/cli/tui.mjs';

for (const [name, theme] of discoverThemes().themes) {
  test(name + ' layout and command fidelity across all widths', () => {
    for (let width = 30; width <= 100; width++) {
      for (const color of ['none','16','256','truecolor']) for (const unicode of [true,false]) {
        const caps = { width, color, unicode, compact: width < 70 };
        const lines = renderDemo(theme, caps, { version: '0.1.16' }).map(stripAnsi);
        for (const line of lines) assert.ok(cellWidth(line) <= width, JSON.stringify({ caps, line }));
        for (const cmd of ['git bisect good <commit>', 'git bisect run npm test', '+ good', 'x bad']) {
          assert.ok(lines.some(line => line.includes(cmd)), JSON.stringify({ caps, cmd }));
        }
      }
    }
  });
  test(name + ' interactive frames', () => {
    for (const width of [24,30,50,60,69,70,74,80,100,160]) {
      for (const approval of [null, { tier:'write', tool:'fs_write', path:'a.txt', args:{content:'sample'} }]) {
        const { lines } = renderScreen({ view:createView(), width, height:24, approval });
        for (const color of ['none','16','256','truecolor']) {
          const frame = themedFrame(theme, { width, color, unicode:true }, lines);
          for (const line of frame) {
            assert.ok(displayWidth(stripAnsi(line)) <= width, JSON.stringify({width, line:stripAnsi(line)}));
            if (color === 'none') assert.equal(line,stripAnsi(line));
          }
        }
      }
    }
  });
}
test('wrap preserves graphemes', () => {
  assert.equal(cellWidth('e\u0301😀'),3);
  assert.deepEqual(wrap('你好世界',3),[...'你好世界']);
});
