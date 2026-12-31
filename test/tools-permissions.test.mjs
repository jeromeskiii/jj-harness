import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './tmp-helper.mjs';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SessionLog } from '../src/session/log.mjs';
import { canonicalJson } from '../src/session/canonical.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { createToolRegistry, validateSchema } from '../src/tools/registry.mjs';
import { createBuiltinTools } from '../src/tools/builtin.mjs';
import { LocalFs } from '../src/runtime/fs-local.mjs';
import { PermissionPolicy } from '../src/runtime/permissions.mjs';
import { Config } from '../src/runtime/config.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';

function tempWs() {
  return makeTempDir('jjh-tools-');
}

function makePolicy({ prompt, allowlist = ['node'], toolDef = { tier: 'write', name: 'fs_write' } }) {
  const ws = tempWs();
  const session = SessionLog.create({
    path: join(ws, 's.jsonl'),
    workspaceRoot: ws,
    redact: (v) => v,
    now: () => new Date('2026-12-01T00:00:00.000Z'),
  });
  const config = { allowlist, sandbox: 'local' };
  const policy = new PermissionPolicy({ session, config, prompt });
  return { session, policy, ws, config, toolDef };
}

test('D2 Tools: schema validation, canonical JSON determinism, frozen tool schemas', () => {
  const schema = {
    type: 'object',
    properties: { a: { type: 'string', minLength: 1 }, b: { type: 'integer' } },
    required: ['a'],
    additionalProperties: false,
  };
  assert.equal(validateSchema(schema, { a: 'x', b: 2 }).ok, true);
  const bad = validateSchema(schema, { b: 1.5, c: true });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.path === '$.a'));
  assert.ok(bad.errors.some((e) => e.path === '$.b'));
  assert.ok(bad.errors.some((e) => e.path === '$.c'));

  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  const regA = createToolRegistry(createBuiltinTools());
  const regB = createToolRegistry([...createBuiltinTools()].reverse());
  assert.equal(JSON.stringify(regA.definitions()), JSON.stringify(regB.definitions()));
  assert.deepEqual(regA.names(), [
    'fs_edit',
    'fs_glob',
    'fs_grep',
    'fs_read',
    'fs_write',
    'jj_bookmark',
    'jj_checkpoint',
    'jj_conflict_hunks',
    'jj_describe',
    'jj_diff',
    'jj_git_push',
    'jj_log',
    'jj_rebase',
    'jj_show',
    'jj_squash',
    'jj_status',
    'jj_undo',
    'process_exec',
    'task',
    'todo_write',
  ]);
  const check = regA.validateArgs('fs_read', { path: 3 });
  assert.equal(check.ok, false);
  assert.equal(check.code, 'TOOL_SCHEMA_INVALID');
  assert.equal(regA.validateArgs('nope', {}).code, 'TOOL_NOT_FOUND');
});

test('P1: read-only tools auto-approve; writes prompt once per session and persist grants as events', async () => {
  let prompts = 0;
  const { session, policy } = makePolicy({
    prompt: async () => {
      prompts++;
      return 'allow_tool';
    },
  });
  const readDef = { name: 'fs_read', tier: 'readonly' };
  const writeDef = { name: 'fs_write', tier: 'write' };

  const read = await policy.evaluate({ toolDef: readDef, args: { path: 'a.txt' }, toolCallId: 'c0' });
  assert.equal(read.allowed, true);
  assert.equal(prompts, 0);

  const first = await policy.evaluate({ toolDef: writeDef, args: { path: 'a.txt' }, toolCallId: 'c1' });
  assert.equal(first.allowed, true);
  assert.equal(prompts, 1);
  assert.equal(session.find('permission/grant').length, 1);
  assert.deepEqual(session.find('permission/grant')[0].data, { kind: 'tool', tool: 'fs_write', decision: 'allow' });

  const second = await policy.evaluate({ toolDef: writeDef, args: { path: 'b.txt' }, toolCallId: 'c2' });
  assert.equal(second.allowed, true);
  assert.equal(prompts, 1, 'grant should avoid prompting again');
  assert.equal(second.reason, 'session_tool_grant');
  assert.equal(session.find('permission/decision').length, 3);
});

test('P1: path grants cannot be escaped via .. segments or absolute paths', async () => {
  const decisions = ['allow_path'];
  let i = 0;
  const { policy, ws } = makePolicy({ prompt: async () => decisions[i++] ?? 'deny' });
  const writeDef = { name: 'fs_write', tier: 'write' };
  const granted = await policy.evaluate({ toolDef: writeDef, args: { path: 'docs' }, toolCallId: 'c1' });
  assert.equal(granted.reason, 'prompt_allow_path');

  const inside = await policy.evaluate({ toolDef: writeDef, args: { path: 'docs/sub/../a.md' }, toolCallId: 'c2' });
  assert.equal(inside.allowed, true);
  assert.equal(inside.reason, 'session_path_grant');
  const absInside = await policy.evaluate({ toolDef: writeDef, args: { path: join(ws, 'docs', 'b.md') }, toolCallId: 'c3' });
  assert.equal(absInside.allowed, true);

  for (const [n, path] of [
    ['c4', 'docs/../pwn.txt'],
    ['c5', './docs/../../pwn.txt'],
    ['c6', join(ws, 'src', 'x.mjs')],
    ['c7', '/etc/passwd'],
    ['c8', 'docs\\..\\pwn.txt'],
  ]) {
    const res = await policy.evaluate({ toolDef: writeDef, args: { path }, toolCallId: n });
    assert.equal(res.allowed, false, `${path} must not match the docs grant`);
    assert.equal(res.error.code, 'PERMISSION_DENIED');
  }
});

test('P1: path grants follow symlinks to their real target', async () => {
  const { policy, ws } = makePolicy({ prompt: async () => 'allow_path' });
  mkdirSync(join(ws, 'docs', 'real'), { recursive: true });
  mkdirSync(join(ws, 'src'));
  symlinkSync(join(ws, 'src'), join(ws, 'docs', 'to-src'));
  symlinkSync('real', join(ws, 'docs', 'to-real'));
  symlinkSync(join(tmpdir(), 'jjh-nonexistent-target'), join(ws, 'docs', 'dangling'));
  const writeDef = { name: 'fs_write', tier: 'write' };
  const granted = await policy.evaluate({ toolDef: writeDef, args: { path: 'docs' }, toolCallId: 'c1' });
  assert.equal(granted.reason, 'prompt_allow_path');

  // Same-grant targets stay allowed, including not-yet-existing files under a symlinked dir.
  for (const [n, path] of [['c2', 'docs/to-real/new.md'], ['c3', 'docs/real/x.md']]) {
    const res = await policy.evaluate({ toolDef: writeDef, args: { path }, toolCallId: n });
    assert.equal(res.reason, 'session_path_grant', path);
  }

  // Symlinks leaving the grant are not covered by it (they fall through to a prompt; deny here).
  const { policy: denyPolicy, ws: ws2 } = makePolicy({ prompt: async () => 'deny' });
  mkdirSync(join(ws2, 'docs'), { recursive: true });
  mkdirSync(join(ws2, 'src'));
  symlinkSync(join(ws2, 'src'), join(ws2, 'docs', 'to-src'));
  symlinkSync(join(tmpdir(), 'jjh-nonexistent-target'), join(ws2, 'docs', 'dangling'));
  denyPolicy.session.append('permission/grant', { kind: 'path', tool: 'fs_write', path: 'docs', decision: 'allow' });
  for (const [n, path] of [
    ['d1', 'docs/to-src'],
    ['d2', 'docs/to-src/x.mjs'],
    ['d3', 'docs/dangling'],
    ['d4', 'docs/dangling/x.txt'],
  ]) {
    const res = await denyPolicy.evaluate({ toolDef: writeDef, args: { path }, toolCallId: n });
    assert.equal(res.allowed, false, `${path} must not ride the docs grant`);
  }
  const ok = await denyPolicy.evaluate({ toolDef: writeDef, args: { path: 'docs/new.md' }, toolCallId: 'd5' });
  assert.equal(ok.allowed, true);
});

test('P1: grant scope is re-enforced by the FS seam, closing the check/use race', async () => {
  const { policy, ws } = makePolicy({ prompt: async () => 'allow_path' });
  mkdirSync(join(ws, 'docs', 'sub'), { recursive: true });
  mkdirSync(join(ws, 'src'));
  const fs = new LocalFs({ root: ws });
  const writeDef = { name: 'fs_write', tier: 'write' };
  const grant = await policy.evaluate({ toolDef: writeDef, args: { path: 'docs' }, toolCallId: 'c1' });
  assert.deepEqual(grant.pathScope, ['docs']);

  // Permission check passes while docs/sub is a real directory...
  const decision = await policy.evaluate({ toolDef: writeDef, args: { path: 'docs/sub/x.txt' }, toolCallId: 'c2' });
  assert.equal(decision.allowed, true);
  assert.deepEqual(decision.pathScope, ['docs']);

  // ...then it is swapped for a symlink to src/ before the write happens.
  rmSync(join(ws, 'docs', 'sub'), { recursive: true });
  symlinkSync(join(ws, 'src'), join(ws, 'docs', 'sub'));
  assert.throws(
    () => fs.write('docs/sub/x.txt', 'pwn', { scope: decision.pathScope }),
    (err) => err.code === 'FS_SCOPE_VIOLATION',
  );
  assert.equal(existsSync(join(ws, 'src', 'x.txt')), false);

  // Scope also guards edits, and does not block legitimate in-scope writes.
  writeFileSync(join(ws, 'src', 'e.txt'), 'old');
  assert.throws(
    () => fs.edit('docs/sub/e.txt', { oldText: 'old', newText: 'new', scope: decision.pathScope }),
    (err) => err.code === 'FS_SCOPE_VIOLATION',
  );
  assert.equal(readFileSync(join(ws, 'src', 'e.txt'), 'utf8'), 'old');
  assert.equal(fs.write('docs/ok.txt', 'ok', { scope: decision.pathScope }).path, 'docs/ok.txt');

  // allow_once is scoped to the exact approved path.
  const { policy: once } = makePolicy({ prompt: async () => 'allow_once' });
  const onceDecision = await once.evaluate({ toolDef: writeDef, args: { path: 'docs/a.txt' }, toolCallId: 'o1' });
  assert.deepEqual(onceDecision.pathScope, ['docs/a.txt']);
  assert.throws(
    () => fs.write('docs/b.txt', 'x', { scope: onceDecision.pathScope }),
    (err) => err.code === 'FS_SCOPE_VIOLATION',
  );

  // A tool-wide grant carries no extra scope.
  const { policy: tool } = makePolicy({ prompt: async () => 'allow_tool' });
  const toolDecision = await tool.evaluate({ toolDef: writeDef, args: { path: 'docs/a.txt' }, toolCallId: 't1' });
  assert.equal(toolDecision.pathScope, undefined);
});

test('S1: a symlink swapped in after every pre-check cannot redirect the write (fd-verified, no truncate)', () => {
  const ws = tempWs();
  mkdirSync(join(ws, 'docs', 'sub'), { recursive: true });
  mkdirSync(join(ws, 'src'));
  writeFileSync(join(ws, 'src', 'keep.txt'), 'precious');
  const fs = new LocalFs({ root: ws });
  // Swap docs/sub for a symlink to src/ in the gap between the last pre-check and open().
  const original = fs._assertSafeWriteTarget.bind(fs);
  let swap = () => {};
  fs._assertSafeWriteTarget = (...args) => {
    const out = original(...args);
    swap();
    return out;
  };
  swap = () => {
    rmSync(join(ws, 'docs', 'sub'), { recursive: true });
    symlinkSync(join(ws, 'src'), join(ws, 'docs', 'sub'));
  };
  const violation = (err) => err.code === 'FS_SCOPE_VIOLATION' || err.code === 'FS_PATH_ESCAPE';

  // New file: nothing may be left behind outside the scope.
  assert.throws(() => fs.write('docs/sub/new.txt', 'pwn', { scope: ['docs'] }), violation);
  assert.equal(existsSync(join(ws, 'src', 'new.txt')), false);

  // Existing file: it must not be truncated or overwritten.
  rmSync(join(ws, 'docs', 'sub'));
  mkdirSync(join(ws, 'docs', 'sub'));
  assert.throws(() => fs.write('docs/sub/keep.txt', 'pwn', { scope: ['docs'] }), violation);
  assert.equal(readFileSync(join(ws, 'src', 'keep.txt'), 'utf8'), 'precious');

  // Same race on edit.
  rmSync(join(ws, 'docs', 'sub'));
  mkdirSync(join(ws, 'docs', 'sub'));
  writeFileSync(join(ws, 'docs', 'sub', 'e.txt'), 'old');
  writeFileSync(join(ws, 'src', 'e.txt'), 'old');
  assert.throws(() => fs.edit('docs/sub/e.txt', { oldText: 'old', newText: 'new', scope: ['docs'] }), violation);
  assert.equal(readFileSync(join(ws, 'src', 'e.txt'), 'utf8'), 'old');

  // Without a race, scoped writes still work and overwrite fully.
  swap = () => {};
  rmSync(join(ws, 'docs', 'sub'));
  mkdirSync(join(ws, 'docs', 'sub'));
  fs.write('docs/sub/ok.txt', 'a long first body', { scope: ['docs'] });
  fs.write('docs/sub/ok.txt', 'short', { scope: ['docs'] });
  assert.equal(readFileSync(join(ws, 'docs', 'sub', 'ok.txt'), 'utf8'), 'short');
});

test('P1: path grants are scoped to a path prefix; process/network always gate per call with allowlist', async () => {
  const decisions = ['allow_path', 'deny', 'deny'];
  let i = 0;
  const { session, policy } = makePolicy({ prompt: async () => decisions[i++] ?? 'deny' });
  const writeDef = { name: 'fs_write', tier: 'write' };
  const ok = await policy.evaluate({ toolDef: writeDef, args: { path: 'src' }, toolCallId: 'c1' });
  assert.equal(ok.allowed, true);
  assert.equal(ok.reason, 'prompt_allow_path');
  const nested = await policy.evaluate({ toolDef: writeDef, args: { path: 'src/deep/b.js' }, toolCallId: 'c2' });
  assert.equal(nested.allowed, true);
  assert.equal(nested.reason, 'session_path_grant');
  const outside = await policy.evaluate({ toolDef: writeDef, args: { path: 'src2/c.js' }, toolCallId: 'c3' });
  assert.equal(outside.allowed, false);
  assert.equal(outside.error.code, 'PERMISSION_DENIED');
  assert.equal(session.find('permission/grant').length, 1);

  // process calls: allowlist required, per-call approval does not grant future calls
  let procPrompts = 0;
  const { session: s2, policy: p2 } = makePolicy({
    prompt: async () => {
      procPrompts++;
      return 'allow_once';
    },
  });
  const execDef = { name: 'process_exec', tier: 'process', command: (args) => args.argv };
  const call1 = await p2.evaluate({ toolDef: execDef, args: { argv: ['curl', 'http://x'] }, toolCallId: 'p1' });
  assert.equal(call1.allowed, false);
  assert.equal(call1.error.code, 'PROCESS_NOT_ALLOWED');
  assert.equal(procPrompts, 0);
  assert.equal(call1.reason, 'not_in_allowlist');

  const call2 = await p2.evaluate({ toolDef: execDef, args: { argv: ['node', '-e', '1'] }, toolCallId: 'p2' });
  assert.equal(call2.allowed, true);
  assert.equal(procPrompts, 1);
  const call3 = await p2.evaluate({ toolDef: execDef, args: { argv: ['node', '-e', '1'] }, toolCallId: 'p3' });
  assert.equal(call3.allowed, true);
  assert.equal(procPrompts, 2, 'every process call gates again');
  // replay of the same callId+argsHash reuses the recorded approval without prompting
  const call2Replay = await p2.evaluate({
    toolDef: execDef,
    args: { argv: ['node', '-e', '1'] },
    toolCallId: 'p2',
  });
  assert.equal(call2Replay.allowed, true);
  assert.equal(call2Replay.reason, 'recorded_approval');
  assert.equal(procPrompts, 2);
  assert.ok(s2.find('permission/approval').length >= 2);
});

test('P1: node -e is only argv[0]-allowlisted, so it is gated per call and logged with argv (local mode is not a sandbox)', async () => {
  const prompts = [];
  const { session, policy } = makePolicy({
    allowlist: ['node', 'git', 'jj'],
    prompt: async (req) => {
      prompts.push(req);
      return 'deny';
    },
  });
  const execDef = { name: 'process_exec', tier: 'process', command: (args) => args.argv };
  const argv = ['node', '-e', 'require("node:fs").writeFileSync("/tmp/pwn", "x")'];
  const res = await policy.evaluate({ toolDef: execDef, args: { argv }, toolCallId: 'e1' });

  assert.equal(res.allowed, false);
  assert.equal(res.reason, 'prompt_denied');
  assert.equal(prompts.length, 1, 'allowlisted argv[0] with dangerous args must still prompt');
  assert.deepEqual(prompts[0].argv, argv);
  assert.deepEqual(session.find('permission/approval')[0].data.argv, argv);
  const decision = session.find('permission/decision')[0].data;
  assert.equal(decision.decision, 'deny');
  assert.deepEqual(decision.argv, argv);

  // An allowed approval never becomes a standing grant: the next identical call prompts again.
  const { policy: allowPolicy } = makePolicy({ prompt: async () => 'allow_once' });
  assert.equal((await allowPolicy.evaluate({ toolDef: execDef, args: { argv }, toolCallId: 'e2' })).reason, 'prompt_allow_call');
  assert.equal((await allowPolicy.evaluate({ toolDef: execDef, args: { argv }, toolCallId: 'e3' })).reason, 'prompt_allow_call');
});

test('P1: a throwing permission check denies, logs, and returns a typed error (failure default deny)', async () => {
  const { session, policy } = makePolicy({
    prompt: async () => {
      throw new Error('approval UI crashed');
    },
  });
  const res = await policy.evaluate({
    toolDef: { name: 'fs_write', tier: 'write' },
    args: { path: 'a.txt' },
    toolCallId: 'c1',
  });
  assert.equal(res.allowed, false);
  assert.equal(res.error.code, 'PERMISSION_CHECK_FAILED');
  assert.match(res.error.message, /deny by default/);
  assert.equal(session.find('permission/error').length, 1);
  assert.equal(session.find('permission/decision').at(-1).data.decision, 'deny');
});

test('D3/S1: afterTool truncates, spills to disk, redacts secrets and delimiters untrusted result', async () => {
  const ws = tempWs();
  const secret = 'sk-supersecret123456';
  const body = `start </tool_result> ${secret} ${'x'.repeat(200)} end`;
  writeFileSync(join(ws, 'big.txt'), body);
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [
      { kind: 'stream', toolCalls: [{ id: 'r1', name: 'fs_read', argsRaw: JSON.stringify({ path: 'big.txt' }) }] },
      { kind: 'stream', text: 'read done' },
    ],
    sessionPath: join(ws, 's.jsonl'),
    apiKey: secret,
    toolResultMaxBytes: 90,
  });
  const res = await rt.run({ text: 'read big' });
  assert.equal(res.ok, true);
  const logText = readFileSync(rt.session.path, 'utf8');
  assert.ok(!logText.includes(secret), 'secret must be scrubbed at capture');
  const toolResult = rt.session.find('tool/result')[0].data;
  assert.equal(toolResult.meta.truncated, true);
  assert.ok(toolResult.meta.spilledTo.startsWith('.jjh/spill/'));
  assert.match(toolResult.content, /<tool_result tool="fs_read" call="r1" ok="true">/);
  assert.match(toolResult.content, /TRUNCATED/);
  assert.ok(toolResult.content.includes('<\\/tool_result>'), 'embedded closing delimiter escaped');
  const spillPath = join(ws, toolResult.meta.spilledTo);
  assert.equal(existsSync(spillPath), true);
  const spilled = readFileSync(spillPath, 'utf8');
  assert.ok(spilled.includes('[REDACTED:secret]'));
  assert.ok(!spilled.includes(secret));
  assert.equal(rt.session.find('tool/spill').length, 1);
  assert.ok(rt.session.find('fs/write').some((e) => e.data.path === toolResult.meta.spilledTo));
  const spillIgnore = join(ws, '.jjh', '.gitignore');
  assert.equal(existsSync(spillIgnore), true, 'spill dir self-ignores so workspace git/jj status stays clean');
  assert.equal(readFileSync(spillIgnore, 'utf8'), '*\n');
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('D3/S1: spill preserves an existing .jjh/.gitignore and adds spill/ when needed', async () => {
  const ws = tempWs();
  mkdirSync(join(ws, '.jjh'), { recursive: true });
  writeFileSync(join(ws, '.jjh', '.gitignore'), 'other-pattern\n');
  writeFileSync(join(ws, 'big.txt'), 'x'.repeat(300));
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [
      { kind: 'stream', toolCalls: [{ id: 'r2', name: 'fs_read', argsRaw: JSON.stringify({ path: 'big.txt' }) }] },
      { kind: 'stream', text: 'read done' },
    ],
    sessionPath: join(ws, 's.jsonl'),
    toolResultMaxBytes: 90,
  });
  const res = await rt.run({ text: 'read big' });
  assert.equal(res.ok, true);
  assert.equal(readFileSync(join(ws, '.jjh', '.gitignore'), 'utf8'), 'other-pattern\nspill/\n');
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('P1: write denial is returned to the model as typed tool error and logged', async () => {
  const ws = tempWs();
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [
      {
        kind: 'stream',
        toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'x.txt', content: 'x' }) }],
      },
      { kind: 'stream', text: 'could not write' },
    ],
    sessionPath: join(ws, 's.jsonl'),
    // default prompt denies non-interactively
  });
  const res = await rt.run({ text: 'write' });
  assert.equal(res.ok, true);
  const toolResult = rt.session.find('tool/result')[0].data;
  assert.equal(toolResult.isError, true);
  assert.equal(toolResult.denied, true);
  assert.match(toolResult.content, /PERMISSION_DENIED/);
  assert.equal(existsSync(join(ws, 'x.txt')), false);
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('D2 Tools: process_exec non-zero exit is marked isError / ok=false', async () => {
  const ws = tempWs();
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: [
      {
        kind: 'stream',
        toolCalls: [
          {
            id: 'p1',
            name: 'process_exec',
            argsRaw: JSON.stringify({ argv: ['node', '-e', 'process.exit(7)'] }),
          },
        ],
      },
      { kind: 'stream', text: 'saw failure' },
    ],
    sessionPath: join(ws, 's.jsonl'),
    approvalPrompt: async () => 'allow_once',
  });
  const res = await rt.run({ text: 'failing process' });
  assert.equal(res.ok, true);
  const toolResult = rt.session.find('tool/result')[0].data;
  assert.equal(toolResult.isError, true);
  assert.match(toolResult.content, /ok="false"/);
  assert.match(toolResult.content, /"exitCode":7/);
  assert.match(toolResult.content, /PROCESS_EXIT_NONZERO/);
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('D2 Tools: a command killed by a signal or with no exit code is marked isError / ok=false', async () => {
  const reg = createToolRegistry(createBuiltinTools());
  const signalExec = await reg.execute('process_exec', { argv: ['node', '-e', '1'] }, {
    process: {
      exec: async () => ({ exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '', timedOut: false, aborted: false }),
    },
  });
  assert.equal(signalExec.ok, false);
  assert.equal(signalExec.isError, true);
  assert.equal(signalExec.result.error.code, 'PROCESS_SIGNALED');

  // jj_* tools surface only exitCode/timedOut; an interrupted jj command (null exit) must still fail.
  const abortedJj = await reg.execute('jj_undo', {}, {
    config: { jjBin: 'jj' },
    session: { events: [] },
    process: { exec: async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: false }) },
  });
  assert.equal(abortedJj.ok, false);
  assert.equal(abortedJj.isError, true);
});

// jj_show / jj_log argv: revset uses -r= (never a bare flag-shaped token); --ignore-working-copy is a global
// flag placed before the subcommand and only when asked for. jj_status/jj_diff never offer it (they need the snapshot).
test('jj_show and jj_log: argv shape, opt-in --ignore-working-copy, readonly tier', async () => {
  const tools = new Map(createBuiltinTools().map((t) => [t.name, t]));
  const run = async (name, args) => {
    let argv;
    const ctx = { config: { jjBin: 'jj' }, process: { exec: async (req) => { argv = req.argv; return { exitCode: 0, stdout: '', stderr: '' }; } } };
    await tools.get(name).execute(args, ctx);
    return argv;
  };
  assert.deepEqual(await run('jj_show', {}), ['jj', '--no-pager', '--color=never', 'show', '--git']);
  assert.deepEqual(await run('jj_show', { revset: '@-', ignoreWorkingCopy: true }), ['jj', '--no-pager', '--color=never', '--ignore-working-copy', 'show', '--git', '-r=@-']);
  assert.deepEqual(await run('jj_show', { revset: '--stat' }), ['jj', '--no-pager', '--color=never', 'show', '--git', '-r=--stat']);
  assert.deepEqual(await run('jj_log', { limit: 3 }), ['jj', '--no-pager', '--color=never', 'log', '--no-graph', '-n', '3']);
  assert.deepEqual(await run('jj_log', { limit: 3, ignoreWorkingCopy: true }), ['jj', '--no-pager', '--color=never', '--ignore-working-copy', 'log', '--no-graph', '-n', '3']);
  assert.equal(tools.get('jj_show').tier, 'readonly');
  const reg = createToolRegistry(createBuiltinTools());
  assert.equal(reg.validateArgs('jj_show', { ignoreWorkingCopy: 'yes' }).ok, false);
  for (const name of ['jj_status', 'jj_diff']) {
    assert.equal(reg.validateArgs(name, { ignoreWorkingCopy: true }).ok, false, `${name} must not accept ignoreWorkingCopy`);
  }
});
