import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './tmp-helper.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { CompactionSubsystem } from '../src/runtime/compaction.mjs';

function tempWs() {
  return makeTempDir('jjh-instructions-');
}

function script(text = 'done') {
  return [{ kind: 'stream', text }];
}

function cleanEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    JJH_MEMORY: 'off',
    ...extra,
  };
}

test('repo instructions: AGENTS.md is injected once as context and reaches the model', async () => {
  const ws = tempWs();
  writeFileSync(join(ws, 'AGENTS.md'), '# Rules\nAlways run blood check before finishing.\n');
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: script(),
    sessionPath: join(ws, 's.jsonl'),
    env: cleanEnv(),
  });
  const res = await rt.run({ text: 'hello' });
  assert.equal(res.ok, true);
  const events = rt.session.find('context/instructions');
  assert.equal(events.length, 1);
  assert.equal(events[0].data.path, 'AGENTS.md');
  assert.match(events[0].data.content, /Always run blood check/);
  const messages = rt.inner.requests[0].messages;
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[1].role, 'user');
  assert.match(messages[1].content, /^<repo_instructions path="AGENTS\.md">/);
  assert.match(messages[1].content, /Always run blood check/);
  assert.equal(messages[2].role, 'user');
  assert.equal(messages[2].content, 'hello');
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('repo instructions: absent file adds no event; instructions:"none" and --instructions path are honored', async () => {
  const empty = tempWs();
  const rtEmpty = createRuntime({
    workspaceRoot: empty,
    provider: 'mock',
    script: script(),
    sessionPath: join(empty, 's.jsonl'),
    env: cleanEnv(),
  });
  await rtEmpty.run({ text: 'hi' });
  assert.equal(rtEmpty.session.find('context/instructions').length, 0);
  assert.equal(rtEmpty.inner.requests[0].messages.length, 2, 'system + user only');

  const named = tempWs();
  writeFileSync(join(named, 'AGENTS.md'), 'root rules');
  writeFileSync(join(named, 'TEAM.md'), 'team rules');
  const rtNamed = createRuntime({
    workspaceRoot: named,
    provider: 'mock',
    script: script(),
    sessionPath: join(named, 'named.jsonl'),
    instructions: 'TEAM.md',
    env: cleanEnv(),
  });
  await rtNamed.run({ text: 'hi' });
  assert.equal(rtNamed.session.find('context/instructions')[0].data.path, 'TEAM.md');
  assert.match(rtNamed.inner.requests[0].messages[1].content, /team rules/);

  const off = tempWs();
  writeFileSync(join(off, 'AGENTS.md'), 'ignored rules');
  const rtOff = createRuntime({
    workspaceRoot: off,
    provider: 'mock',
    script: script(),
    sessionPath: join(off, 'off.jsonl'),
    instructions: 'none',
    env: cleanEnv(),
  });
  await rtOff.run({ text: 'hi' });
  assert.equal(rtOff.session.find('context/instructions').length, 0);

  const viaEnv = tempWs();
  writeFileSync(join(viaEnv, 'AGENTS.md'), 'env default');
  const rtEnv = createRuntime({
    workspaceRoot: viaEnv,
    provider: 'mock',
    script: script(),
    sessionPath: join(viaEnv, 'env.jsonl'),
    env: cleanEnv({ JJH_INSTRUCTIONS: 'AGENTS.md' }),
  });
  await rtEnv.run({ text: 'hi' });
  assert.equal(rtEnv.session.find('context/instructions').length, 1);
});

test('repo instructions: resume never duplicates the event; oversized files are marked truncated', async () => {
  const ws = tempWs();
  writeFileSync(join(ws, 'AGENTS.md'), 'x'.repeat(40000));
  const sessionPath = join(ws, 's.jsonl');
  const first = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: script(),
    sessionPath,
    seal: false,
    env: cleanEnv(),
  });
  await first.run({ text: 'one', seal: false });
  assert.equal(first.session.find('context/instructions').length, 1);
  assert.equal(first.session.find('context/instructions')[0].data.truncated, true);
  assert.match(first.session.find('context/instructions')[0].data.content, /repo instructions truncated/);

  const second = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: script('two'),
    resumePath: sessionPath,
    env: cleanEnv(),
  });
  await second.run({ text: 'two' });
  assert.equal(second.session.find('context/instructions').length, 1, 'resume must not append a second one');
});

test('repo skills: .agents/skills/*/SKILL.md inject a compact index after AGENTS.md, dedupe on resume, and honor none', async () => {
  const ws = tempWs();
  writeFileSync(join(ws, 'AGENTS.md'), 'ROOT RULES');
  mkdirSync(join(ws, '.agents/skills/alpha'), { recursive: true });
  mkdirSync(join(ws, '.agents/skills/beta'), { recursive: true });
  writeFileSync(join(ws, '.agents/skills/alpha/SKILL.md'), '---\nname: alpha\ndescription: ALPHA SKILL\n---\n\nSKILL BODY');
  writeFileSync(join(ws, '.agents/skills/beta/SKILL.md'), 'BETA SKILL\nSKILL BODY');
  const sessionPath = join(ws, 's.jsonl');
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: script(),
    sessionPath,
    seal: false,
    env: cleanEnv(),
  });
  const res = await rt.run({ text: 'hello', seal: false });
  assert.equal(res.ok, true);
  const events = rt.session.find('context/instructions');
  assert.deepEqual(
    events.map((e) => e.data.path),
    ['AGENTS.md', '.agents/skills/*/SKILL.md'],
  );
  assert.match(events[1].data.content, /- alpha: ALPHA SKILL \[\.agents\/skills\/alpha\/SKILL\.md\]/);
  assert.match(events[1].data.content, /- beta: BETA SKILL \[\.agents\/skills\/beta\/SKILL\.md\]/);
  assert.doesNotMatch(events[1].data.content, /SKILL BODY/);
  assert.ok(events[1].data.bytes < 1000, 'index stays compact');
  const messages = rt.inner.requests[0].messages;
  assert.match(messages[1].content, /ROOT RULES/);
  assert.match(messages[2].content, /^<repo_instructions path="\.agents\/skills\/\*\/SKILL\.md">/);
  assert.match(messages[2].content, /ALPHA SKILL/);
  assert.equal(validateReplay(rt.session.entries()).ok, true);

  const resumed = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: script('two'),
    resumePath: sessionPath,
    env: cleanEnv(),
  });
  await resumed.run({ text: 'two' });
  assert.equal(resumed.session.find('context/instructions').length, 2, 'resume must not duplicate the skill index');

  const off = tempWs();
  writeFileSync(join(off, 'AGENTS.md'), 'RULES');
  mkdirSync(join(off, '.agents/skills/alpha'), { recursive: true });
  writeFileSync(join(off, '.agents/skills/alpha/SKILL.md'), 'SKILL');
  const rtOff = createRuntime({
    workspaceRoot: off,
    provider: 'mock',
    script: script(),
    sessionPath: join(off, 'off.jsonl'),
    skills: 'none',
    env: cleanEnv(),
  });
  await rtOff.run({ text: 'hi' });
  assert.equal(rtOff.session.find('context/instructions').length, 1);
});

test('repo skills: YAML folded/literal block descriptions are folded into the index line', async () => {
  const ws = tempWs();
  mkdirSync(join(ws, '.agents/skills/folded'), { recursive: true });
  mkdirSync(join(ws, '.agents/skills/literal'), { recursive: true });
  writeFileSync(
    join(ws, '.agents/skills/folded/SKILL.md'),
    '---\nname: folded\ndescription: >\n  First line of the\n  folded description.\n---\n\nBODY',
  );
  writeFileSync(
    join(ws, '.agents/skills/literal/SKILL.md'),
    '---\nname: literal\ndescription: |\n  Literal line one\n  literal line two\n---\n\nBODY',
  );
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: script(),
    sessionPath: join(ws, 's.jsonl'),
    env: cleanEnv(),
  });
  await rt.run({ text: 'hi' });
  const index = rt.session.find('context/instructions')[0].data.content;
  assert.match(index, /- folded: First line of the folded description\. \[\.agents\/skills\/folded\/SKILL\.md\]/);
  assert.match(index, /- literal: Literal line one literal line two \[\.agents\/skills\/literal\/SKILL\.md\]/);
  assert.doesNotMatch(index, /: [>|]/);
});

test('repo instructions: compaction retains the instructions message like a pinned file', async () => {
  const ws = tempWs();
  writeFileSync(join(ws, 'AGENTS.md'), 'KEEP THESE RULES');
  const rt = createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script: script(),
    sessionPath: join(ws, 's.jsonl'),
    env: cleanEnv(),
  });
  await rt.run({ text: 'seed' });
  const entries = rt.session.entries();
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '<repo_instructions path="AGENTS.md">\nKEEP THESE RULES\n</repo_instructions>' },
    { role: 'user', content: 'old turn' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'recent turn' },
    { role: 'assistant', content: 'recent answer' },
  ];
  let seq = 0;
  const fakeSession = { lastOfType: () => null, append: (type, data) => ({ seq: ++seq, type, data }), entries: () => entries };
  const sub = new CompactionSubsystem({
    config: { contextWindow: 1, compactionMargin: 0, recentTurns: 1 },
    session: fakeSession,
    llm: { summarize: async () => 'SUMMARY' },
  });
  const res = await sub.compact({ messages, turn: 2, step: 1, atTurnBoundary: true });
  assert.equal(res.compacted, true);
  assert.ok(res.event.data.postMessages.some((m) => m.content.startsWith('<repo_instructions')), 'instructions survive compaction');
  assert.equal(res.event.data.pinnedRetained, 1);
});
