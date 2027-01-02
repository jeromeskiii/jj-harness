import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalChoice, createView, renderBody, renderScreen, completionFor, displayWidth, wrapText } from '../src/cli/tui.mjs';
import { stripAnsi, cellWidth } from '../src/cli/ui/ansi.mjs';
import { themedFrame } from '../src/cli/ui/frame.mjs';
import { discoverThemes } from '../src/cli/ui/theme.mjs';

const plain = screen => screen.lines.map(stripAnsi).join('\n');
const approval = { tier:'write', tool:'fs_edit', path:'docs/architecture/components/new-component.md', args:{oldText:'old text',newText:'new text with a very long line for inspection'} };
test('approval decisions stay visible and details can be paged at tiny sizes', () => {
  const view = createView(); view.running = true;
  view.subagents = [{name:'worker',state:'running'}];
  for (const width of [24,30,40,80]) for (const height of [6,8,12,24]) {
    const screen = renderScreen({view,width,height,approval,queue:['next'],approvalPage:0});
    const text = plain(screen);
    assert.match(text,/\[y\]/);
    assert.match(text,/\[n\]/);
    assert.match(text,/\[a\]/);
    assert.match(text,/\[p\]/);
    assert.match(text,/Approval/i);
    assert.ok(screen.approvalPages >= 1);
    const pages = Array.from({length:screen.approvalPages},(_,approvalPage)=>plain(renderScreen({view,width,height,approval,approvalPage,queue:['next']})));
    assert.ok(pages.some(x=>x.includes('old text')));
    assert.ok(pages.some(x=>x.includes('new text')));
    for(const page of pages) for(const line of page.split('\n')) assert.ok(cellWidth(line)<=width);
  }
});
test('completion viewport contains the real selected item even with one visible row', () => {
  const items = Array.from({length:6},(_,i)=>({label:'/item'+i}));
  for(const height of [6,8,12,24]) for(let selected=0;selected<6;selected++) {
    const screen=renderScreen({view:createView(),width:40,height,input:{text:'/',cursor:1},completion:{items,selected},queue:['next']});
    assert.match(plain(screen),new RegExp('> /item'+selected+'(?: |$)'));
  }
});
test('no-color ASCII chrome has a textual focus marker and preserves content', () => {
  const theme=discoverThemes().themes.values().next().value;
  const view=createView();
  const screen=renderScreen({view,width:40,height:12,unicode:false,color:'none',input:{text:'é',cursor:1},completion:{items:[{label:'one'},{label:'two'}],selected:1}});
  const text=themedFrame(theme,{width:40,color:'none',unicode:false},screen.frameRows??screen.lines).join('\n');
  assert.match(text,/> two/);
  assert.match(text,/> é/);
  assert.doesNotMatch(text,/[❯·…⠋↳]/u);
});
test('shared grapheme widths and completion offsets agree', () => {
  assert.equal(displayWidth('👩‍💻🇺🇸'),4);
  assert.deepEqual(wrapText('👩‍💻🇺🇸',2),['👩‍💻','🇺🇸']);
  const text='👩‍💻 @src';
  const completed=completionFor(text,6,{files:['src/main.mjs']});
  assert.equal(completed.query,'src');
  assert.equal(text.slice(completed.start,completed.end),'@src');
  const screen=renderScreen({view:createView(),width:40,height:12,input:{text:'👩‍💻',cursor:1}});
  assert.equal(screen.cursorCol,5);
});
test('compact status prioritizes state and persistent help', () => {
  const view=createView(); view.running=true; view.contextTokens=60000;
  for(const width of [24,30,40,60,100]) {
    const footer=stripAnsi(renderScreen({view,width,height:12,maxCostUsd:1,spentUsd:0.12}).lines.at(-1));
    assert.match(footer,/working/);
    assert.match(footer,/\/help/);
    assert.ok(cellWidth(footer)<=width);
  }
});

test('typed-ahead text never grants approval', () => {
  const req = { tier: 'write', tool: 'fs_write', path: 'a.txt' };
  for (const text of ['and', 'yes please', 'apply', 'pn']) {
    assert.equal(approvalChoice({ key: 'text', text }, req), undefined, text);
  }
  assert.equal(approvalChoice({ key: 'text', text: 'y' }, req), 'allow_once');
  assert.equal(approvalChoice({ key: 'text', text: 'yy' }, req), 'allow_once');
});

test('long info lines wrap instead of being clipped', () => {
  const view = createView();
  view.blocks.push({ role: 'info', text: 'word '.repeat(40) + 'TAIL' });
  const lines = renderBody(view, 40).map(stripAnsi);
  assert.match(lines.at(-1), /TAIL/);
  for (const line of lines) assert.ok(cellWidth(line) <= 40);
});

test('long composer input soft-wraps with the cursor on the right row', () => {
  const text = 'a'.repeat(50);
  const screen = renderScreen({ view: createView(), width: 24, height: 20, input: { text, cursor: 50 } });
  const rows = screen.lines.slice(-4, -1).map(stripAnsi);
  assert.deepEqual(rows, ['❯ ' + 'a'.repeat(22), '  ' + 'a'.repeat(22), '  ' + 'a'.repeat(6)]);
  assert.equal(screen.cursorCol, 9);
  assert.equal(screen.cursorRow, 19);
});
