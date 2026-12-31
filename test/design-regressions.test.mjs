import test from 'node:test';
import assert from 'node:assert/strict';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from './tmp-helper.mjs';
import { captureFrames, createPlaywrightDriver, loadPinnedPlaywright, PLAYWRIGHT_PIN } from '../design/capture.mjs';
import { runGate } from '../design/gate.mjs';
import { fixtureDriver, runFixtureSuite, resolveSliceRoute, SLICE_ROOT } from '../design/eval.mjs';
import { scanSpacingSource, scanSpacingTree } from '../design/spacing-scale.mjs';
import { runCritic, validateCriticResult } from '../design/critic.mjs';
import { loadIntent } from '../design/load.mjs';
import { mutationFromJjSession } from '../design/adapter-jj.mjs';

test('only consecutive identical failures accrue toward the cap', async () => {
  let attempts = [];
  for (let i = 0; i < 3; i++) {
    const result = await runGate({ sourceRoot: SLICE_ROOT, attempts });
    assert.equal(result.report.status, 'pass');
    assert.equal(result.identicalFailure, false);
    assert.equal(result.blocked, null);
    attempts = result.attempts;
  }
  const first = await runGate({ attempts });
  const repeat = await runGate({ attempts: first.attempts });
  assert.equal(repeat.identicalFailure, true);
  assert.equal(repeat.blocked, null);
  assert.equal((await runGate({ attempts: repeat.attempts })).blocked.reason, 'identical-failure');
});

test('unresolved and absent routes dispose the driver exactly once', async () => {
  let calls = 0;
  const driver = { dispose() { calls++; } };
  await captureFrames({ driver, routes: ['/unknown'], resolveRoute: () => null });
  await runGate({ driver, changeClass: 'batch' });
  assert.equal(calls, 2);
});

const importer = (version) => async (spec) => spec === 'playwright'
  ? { chromium: { launch: async () => ({ close() {} }) } }
  : { default: { version } };

test('reject an installed Playwright version other than the pin', async () => {
  await assert.rejects(loadPinnedPlaywright(importer('0.1.0')), { code: 'PLAYWRIGHT_VERSION' });
});

test('Chromium capture reads accessible nodes and detaches the session', async () => {
  let detached = false;
  const driver = await createPlaywrightDriver({ importer: importer(PLAYWRIGHT_PIN) });
  const session = {
    async send(method) {
      assert.equal(method, 'Accessibility.getFullAXTree');
      return { nodes: [{ ignored: true }, {
        role: { value: 'button' }, name: { value: 'Save' },
        properties: [{ name: 'focused', value: { value: true } }],
      }] };
    },
    async detach() { detached = true; },
  };
  const page = { context: () => ({ newCDPSession: async () => session }) };
  assert.deepEqual(await driver.a11y(page), [{ role: 'button', name: 'Save', focused: true }]);
  assert.equal(detached, true);
  await driver.dispose();
});

test('fixture URL is navigable and changed screenshot bytes fail comparison', async () => {
  assert.match(resolveSliceRoute('/slice'), /^file:\/\//);
  const driver = { ...fixtureDriver(), screenshot: async () => Buffer.from('changed') };
  await assert.rejects(runFixtureSuite({ driver }), /golden/i);
});

test('intent validates every supplied rule', () => {
  for (const check of ['  ', 'made-up']) {
    assert.throws(() => loadIntent({ density: { check, criticRule: 'overflow' } }), /rule/i);
  }
});

test('critic rejects nonfinite scores, incomplete targets and implicit model reuse', async () => {
  assert.throws(() => validateCriticResult({ defects: [], rubricScore: NaN }), /rubricScore/);
  const defect = { rank: 1, severity: 'blocking', region: { route: '/', viewport: 320, selector: 'p' } };
  for (const item of [defect, { ...defect, rule: 'overflow', region: {} }]) {
    assert.throws(() => validateCriticResult({ defects: [item], rubricScore: 1 }), { code: 'CRITIC_SCHEMA' });
  }
  await assert.rejects(runCritic({ generatorModel: 'critic' }), { code: 'CRITIC_MODEL' });
});

test('legacy events retain the latest hash and tool per file', () => {
  const write = (sha256) => ({ type: 'fs/write', data: { path: 'card.css', sha256 } });
  const events = [write('old'), write('new'), { type: 'worktree/mutation', data: { path: 'card.css', tool: 'fs_edit' } }];
  assert.deepEqual(mutationFromJjSession({ events }).files, [{ path: 'card.css', sha256: 'new', tool: 'fs_edit' }]);
});

function scan(file, source) {
  return scanSpacingSource({ file, source, spacing: [0, 16], modes: { 'spacing-scale': 'report' } });
}

test('compact and nested SCSS preserve enclosing symbols and skip comments', () => {
  const source = '.card{margin:23px; /* gap: 13px; */ &:hover { gap:16px; } // gap: 11px;\n padding: 7px;}';
  assert.deepEqual(scan('a.scss', source).map(v => [v.symbol, v.value]), [['.card', '23px'], ['.card', '7px']]);
});

test('JSX styles support numeric pixels and camelCase declarations', () => {
  const source = '<div style={{padding:23, marginTop:"7px", rowGap:16}} />';
  assert.deepEqual(scan('a.tsx', source).map(v => v.value), ['23px', '7px']);
});

test('directory symlinks never recurse', { skip: process.platform === 'win32' }, () => {
  const root = makeTempDir('spacing-');
  writeFileSync(join(root, 'a.css'), '.card{padding:23px}');
  symlinkSync(root, join(root, 'loop'), 'dir');
  assert.equal(scanSpacingTree({ root }).violations.length, 1);
});

test('a URL regex before JSX does not hide same-line styles', () => {
  const source = String.raw`const re = /https?:\/\//; const card = <div style={{padding:"23px"}} />; // margin: 11px`;
  assert.deepEqual(scan('card.tsx', source).map(v => v.value), ['23px']);
});

test('tagged CSS templates and JSX object styles coexist', () => {
  const source = 'const Card = styled.div`padding:23px; gap: 7px;`; const el = <Card style={{marginTop:19}} />;';
  assert.deepEqual(scan('card.jsx', source).map(v => v.value), ['23px', '7px', '19px']);
});

test('a backtick regex does not change JSX style parsing', () => {
  const source = 'const re = /`/; const el = <Card style={{padding:23}} />;';
  assert.deepEqual(scan('card.tsx', source).map(v => v.value), ['23px']);
});

test('JSX inside a template interpolation uses object values', () => {
  const source = 'const page = `${render(<div style={{padding:23}} />)}`;';
  assert.deepEqual(scan('card.tsx', source).map(v => v.value), ['23px']);
});

test('template strings can supply JSX style property values', () => {
  const source = 'const style = { padding: `23px`, gap: `${size}px 7px` };';
  assert.deepEqual(scan('card.tsx', source).map(v => v.value), ['23px', '7px']);
});

test('inline style values end at the attribute boundary', () => {
  const source = '<div style="padding:23px"><p style="margin:9px">';
  assert.deepEqual(scan('card.html', source).map(v => v.value), ['23px', '9px']);
});

test('incomplete JSX preserves numeric styles', () => {
  assert.deepEqual(scan('card.jsx', 'const e=<div style={{padding:23}}><span').map(v => v.value), ['23px']);
});

test('interpolation suffixes are not independent lengths', () => {
  const source = 'const style = { padding: `${1}6px` };';
  assert.deepEqual(scan('card.tsx', source + 'const Box = styled.div`gap: ${size}6px 7px;`;').map(v => v.value), ['7px']);
});

test('CSS interpolation results are scanned without unrelated JS strings', () => {
  const source = 'const unrelated = "gap: 9px"; const Box = styled.div`${p => p.big && "padding: 23px;"}`;';
  assert.deepEqual(scan('card.tsx', source).map(v => v.value), ['23px']);
});

test('spacing values traverse alternatives and TS wrappers but not call arguments', () => {
  const source = 'const s={padding: compact ? 16 : 23, gap: x || "7px", margin:"9px" as const, inset: fn(29)}';
  assert.deepEqual(scan('card.tsx', source).map(v => v.value), ['23px', '7px', '9px']);
});

test('unrelated style changes preserve sibling fingerprints', () => {
  const source = 'const first = {padding:23}; const second = {padding:23};';
  assert.equal(scan('styles.tsx', source)[1].fingerprint, scan('styles.tsx', source.replace('23', '16'))[0].fingerprint);
});

test('plain CSS templates retain declarations and skip partial units', () => {
  const source = 'const card = `margin:23px; gap: 5px${unit};`;';
  assert.deepEqual(scan('card.tsx', source).map(v => v.value), ['23px']);
});

test('Vue bindings support shorthand, long form, arrays and static attributes', () => {
  const source = `<div :style="{padding: '23px'}" /><p v-bind:style="[{gap: 9}]" style="margin:7px"/>`;
  assert.deepEqual(scan('card.vue', source).map(v => v.value), ['23px', '9px', '7px']);
});

test('Vue preprocessor styles ignore line comments', () => {
  for (const lang of ['scss', 'less']) {
    const source = `<style scoped lang="${lang}">.a{ // margin: 23px;\n padding:7px; }</style>`;
    assert.deepEqual(scan('card.vue', source).map(v => v.value), ['7px']);
  }
});

test('nested CSS templates produce one finding per declaration', () => {
  const source = 'const Box = styled.div`${p => `padding:23px;`}`;';
  assert.deepEqual(scan('card.tsx', source).map(v => v.value), ['23px']);
});
