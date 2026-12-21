import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SessionLog } from '../src/session/log.mjs';
import { canonicalJson } from '../src/session/canonical.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { createToolRegistry, validateSchema } from '../src/tools/registry.mjs';
import { createBuiltinTools } from '../src/tools/builtin.mjs';
import { PermissionPolicy } from '../src/runtime/permissions.mjs';
import { Config } from '../src/runtime/config.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';

function tempWs() {
  return mkdtempSync(join(tmpdir(), 'jjh-tools-'));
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
    'jj_checkpoint',
    'jj_diff',
    'jj_log',
    'jj_status',
    'jj_undo',
    'process_exec',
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
