import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Config } from '../src/runtime/config.mjs';
import { LocalProcess } from '../src/runtime/process-local.mjs';
import { LocalFs } from '../src/runtime/fs-local.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { makeTempDir } from './tmp-helper.mjs';

const call = (id, args) => ({
  kind: 'stream',
  toolCalls: [{ id, name: 'fs_read', argsRaw: JSON.stringify(args) }],
});

test('spilled tool output can be paged past the truncation limit', async () => {
  const ws = makeTempDir('jjh-spill-');
  writeFileSync(join(ws, 'big.txt'), `${'a'.repeat(20000)}TAIL_MARKER`);
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [
      call('c1', { path: 'big.txt' }),
      call('c2', { path: '.jjh/spill/c1.txt', startLine: 22, endLine: 23 }),
      { kind: 'stream', text: 'done' },
    ],
    sessionPath: join(ws, 's.jsonl'),
  });
  const res = await rt.run({ text: 'read big' });
  assert.equal(res.ok, true);
  const [first, second] = rt.session.find('tool/result').map((e) => e.data);
  assert.equal(first.meta.truncated, true);
  assert.match(first.content, /startLine/);
  assert.ok(second.content.includes('TAIL_MARKER'), 'tail must reach the model');
});

function manyFiles() {
  const ws = makeTempDir('jjh-walk-');
  for (let i = 0; i < 600; i++) writeFileSync(join(ws, `f${String(i).padStart(4, '0')}.txt`), 'x\n');
  writeFileSync(join(ws, 'zzz.txt'), 'NEEDLE\n');
  return ws;
}

test('grep searches every file, not only the first glob page', () => {
  const fs = new LocalFs({ root: manyFiles() });
  const res = fs.grep('NEEDLE');
  assert.deepEqual(res.matches, [{ path: 'zzz.txt', line: 1, text: 'NEEDLE' }]);
  assert.equal(res.truncated, false);
});

test('glob reports when its result list is capped', () => {
  const fs = new LocalFs({ root: manyFiles() });
  const capped = fs.globDetailed('**/*');
  assert.equal(capped.matches.length, 500);
  assert.equal(capped.truncated, true);
  assert.equal(fs.globDetailed('zzz.txt').truncated, false);
});

test('grep searches files larger than maxReadBytes', () => {
  const ws = makeTempDir('jjh-bigfile-');
  writeFileSync(join(ws, 'big.log'), `${'filler line\r\n'.repeat(100)}HAYSTACK\r\nlast`);
  const fs = new LocalFs({ root: ws, maxReadBytes: 64 });
  const res = fs.grep('HAYSTACK');
  assert.deepEqual(res.matches, [{ path: 'big.log', line: 101, text: 'HAYSTACK' }]);
  assert.equal(res.skipped, undefined);
});

test('grep names files it cannot fully search because one line exceeds maxReadBytes', () => {
  const ws = makeTempDir('jjh-longline-');
  writeFileSync(join(ws, 'min.js'), 'x'.repeat(200_000));
  const res = new LocalFs({ root: ws, maxReadBytes: 1024 }).grep('HAYSTACK');
  assert.deepEqual(res.skipped, ['min.js']);
});

test('a timeout beyond the timer range does not kill the command at once', async () => {
  const ws = makeTempDir('jjh-timeout-');
  const proc = new LocalProcess({ root: ws, allowlist: ['node'] });
  const res = await proc.exec({
    argv: ['node', '-e', 'setTimeout(() => {}, 200)'],
    timeoutMs: 3_000_000_000,
  });
  assert.equal(res.timedOut, false);
  assert.equal(res.exitCode, 0);
});

const JJ_BIN = process.env.JJH_JJ_BIN || 'jj';

test(
  'task reports workspaces and commits it could not clean up',
  { skip: spawnSync(JJ_BIN, ['--version']).status !== 0 && 'jj not installed' },
  async (t) => {
    const repo = makeTempDir('jjh-cleanup-');
    const jj = (args) => spawnSync(JJ_BIN, args, { cwd: repo });
    jj(['git', 'init']);
    jj(['config', 'set', '--repo', 'user.name', 'Test']);
    jj(['config', 'set', '--repo', 'user.email', 't@e.com']);

    const exec = LocalProcess.prototype.exec;
    t.mock.method(LocalProcess.prototype, 'exec', function patched(request) {
      const failing = ['forget', 'abandon'].some((word) => request.argv.includes(word));
      return failing ? Promise.resolve({ exitCode: 1, stdout: '', stderr: 'boom' }) : exec.call(this, request);
    });

    const args = { name: 'alpha', prompt: 'write then die' };
    const rt = createRuntime({
      workspaceRoot: repo,
      provider: 'mock',
      jjBin: JJ_BIN,
      configPath: 'none',
      autoVerify: false,
      approvalPrompt: async () => 'allow_once',
      script: [
        { kind: 'stream', toolCalls: [{ id: 't1', name: 'task', argsRaw: JSON.stringify(args) }] },
        { kind: 'stream', text: 'done' },
      ],
      sessionPath: join(makeTempDir('jjh-cleanup-sess-'), 's.jsonl'),
      // The script ends after one write, so the worker fails and its commit must be discarded.
      subagentScripts: {
        alpha: [{ toolCalls: [{ id: 'a1', name: 'fs_write', argsRaw: '{"path":"a.txt","content":"a"}' }] }],
      },
    });
    await rt.run({ text: 'fan out' });
    const content = rt.session.find('tool/result')[0].data.content;
    const payload = JSON.parse(content.slice(content.indexOf('\n') + 1, content.lastIndexOf('\n')));
    assert.deepEqual(
      payload.cleanupFailures.map((f) => f.action),
      ['workspace forget', 'abandon'],
    );
    assert.match(payload.cleanupFailures[0].message, /boom/);
  },
);

test('read and glob caps can be set by option or environment', () => {
  const ws = makeTempDir('jjh-caps-');
  const load = (options, env = {}) =>
    Config.load({ env: { PATH: '/usr/bin:/bin', ...env }, workspaceRoot: ws, configPath: 'none', ...options });
  assert.equal(load({}).maxReadBytes, 2 * 1024 * 1024);
  assert.equal(load({}).maxGlobResults, 500);
  const env = { JJH_MAX_READ_BYTES: '100', JJH_MAX_GLOB_RESULTS: '7' };
  assert.equal(load({}, env).maxReadBytes, 100);
  assert.equal(load({}, env).maxGlobResults, 7);
  assert.equal(load({ maxGlobResults: 9 }, env).maxGlobResults, 9);
  assert.throws(() => load({ maxReadBytes: 0 }), /max-read-bytes/);
  assert.throws(() => load({}, { JJH_MAX_GLOB_RESULTS: 'many' }), /max-glob-results/);
});

test('the configured glob cap reaches the fs_glob tool', async () => {
  const ws = makeTempDir('jjh-capwire-');
  for (const name of ['a.txt', 'b.txt']) writeFileSync(join(ws, name), 'x');
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    configPath: 'none',
    maxGlobResults: 1,
    script: [
      { kind: 'stream', toolCalls: [{ id: 'g1', name: 'fs_glob', argsRaw: '{"pattern":"*.txt"}' }] },
      { kind: 'stream', text: 'done' },
    ],
    sessionPath: join(ws, 's.jsonl'),
  });
  await rt.run({ text: 'list' });
  assert.match(rt.session.find('tool/result')[0].data.content, /"truncated":true/);
});
