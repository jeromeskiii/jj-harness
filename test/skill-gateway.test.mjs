// Port of skill-engine's acceptance suite, plus runtime integration (exposure + per-call denial).
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './tmp-helper.mjs';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PermissionError,
  RiskLevel,
  SkillCatalog,
  ToolGateway,
  createSkill,
  createTask,
  createToolPolicy,
  gatewayFromPolicy,
} from '../src/runtime/skill-gateway.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { main } from '../src/cli/main.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { LOW, MEDIUM, HIGH, CRITICAL } = RiskLevel;

function activate(catalog, objective, risk = LOW, metadata = {}) {
  return catalog.activate(createTask({ objective, risk, metadata }));
}

function denies(fn, pattern) {
  assert.throws(fn, (err) => err instanceof PermissionError && pattern.test(err.message), String(pattern));
}

function system() {
  const catalog = new SkillCatalog([
    createSkill({
      name: 'debugger',
      tools: ['dump_stack', 'gdb_inspect'],
      triggers: ['debug', 'debugging', 'debugger', 'deadlock', 'deadlocks', 'stacktrace'],
      maxRisk: HIGH,
    }),
    createSkill({
      name: 'database_migrator',
      tools: ['execute_sql_migration'],
      triggers: ['migrate', 'migration', 'migrations', 'schema', 'postgres'],
      minRisk: MEDIUM,
    }),
    createSkill({
      name: 'security_scanner',
      tools: ['run_exploit_payload'],
      triggers: ['vuln', 'vulnerability', 'vulnerabilities', 'pentest', 'penetration-test'],
      minRisk: HIGH,
    }),
  ]);
  const gateway = new ToolGateway(catalog, [
    { name: 'read_file', baseline: true },
    {
      name: 'write_file',
      baseline: true,
      argumentValidator: (args) => typeof args.path === 'string' && args.path.trim() !== '',
    },
    { name: 'dump_stack' },
    { name: 'gdb_inspect', minRisk: HIGH },
    { name: 'execute_sql_migration', minRisk: MEDIUM },
    { name: 'run_exploit_payload', minRisk: HIGH, requiresConfirmation: true },
  ]);
  return { catalog, gateway };
}

test('exact token match activates with a trigger reason', () => {
  const { catalog } = system();
  const matches = activate(catalog, 'Please debug the worker.');
  assert.deepEqual(matches.map((m) => m.skill.name), ['debugger']);
  assert.deepEqual([...matches[0].reasons], ['trigger']);
});

test('explicit aliases activate', () => {
  const { catalog } = system();
  const cases = [
    ['Investigating and debugging the failure', LOW, 'debugger'],
    ['Run a database migration', MEDIUM, 'database_migrator'],
    ['Run database migrations', MEDIUM, 'database_migrator'],
    ['Perform a vuln audit', HIGH, 'security_scanner'],
    ['Perform a vulnerability audit', HIGH, 'security_scanner'],
  ];
  for (const [objective, risk, expected] of cases) {
    assert.ok(activate(catalog, objective, risk).some((m) => m.skill.name === expected), objective);
  }
});

test('substring does not activate', () => {
  const { catalog } = system();
  assert.deepEqual(activate(catalog, 'The schematic blueprint has arrived.', MEDIUM), []);
});

test('multiword punctuation normalization, no inflection guessing, unicode case folding', () => {
  const reviewer = new SkillCatalog([createSkill({ name: 'reviewer', triggers: ['code-review'] })]);
  for (const objective of ['code review', 'code-review', 'code_review']) {
    assert.equal(activate(reviewer, objective).length, 1, objective);
  }
  assert.deepEqual(activate(reviewer, 'code reviews'), []);
  const cafe = new SkillCatalog([createSkill({ name: 'cafe', triggers: ['café'] })]);
  assert.equal(activate(cafe, 'CAFÉ').length, 1);
});

test('skill risk gate, including explicit skill requests', () => {
  const { catalog } = system();
  assert.deepEqual(activate(catalog, 'Perform a pentest', LOW), []);
  assert.equal(activate(catalog, 'Perform a pentest', HIGH)[0].skill.name, 'security_scanner');
  assert.deepEqual(activate(catalog, '', LOW, { skills: 'database_migrator' }), []);
  const medium = activate(catalog, '', MEDIUM, { skills: 'database_migrator' });
  assert.equal(medium[0].skill.name, 'database_migrator');
  assert.deepEqual([...medium[0].reasons], ['explicit_skill']);
});

test('closed-registry exposure: baseline only, then skill tools unlock', () => {
  const { catalog, gateway } = system();
  const none = activate(catalog, 'Read documentation.');
  assert.deepEqual(gateway.exposedTools(none), new Set(['read_file', 'write_file']));
  const allowed = gateway.exposedTools(activate(catalog, 'Please debug this deadlock.'));
  assert.ok(allowed.has('dump_stack') && allowed.has('gdb_inspect'));
  assert.ok(!allowed.has('execute_sql_migration'));
});

test('exposure does not bypass per-call tool risk', () => {
  const { catalog, gateway } = system();
  const task = createTask({ objective: 'Please debug this.', risk: LOW });
  const active = catalog.activate(task);
  gateway.authorize({ name: 'dump_stack' }, task, active);
  denies(() => gateway.authorize({ name: 'gdb_inspect' }, task, active), /risk/);
});

test('confirmation is checked per call and must be exactly true', () => {
  const { catalog, gateway } = system();
  const task = createTask({ objective: 'Perform a vulnerability audit', risk: HIGH });
  const active = catalog.activate(task);
  denies(() => gateway.authorize({ name: 'run_exploit_payload' }, task, active), /confirmation/);
  denies(() => gateway.authorize({ name: 'run_exploit_payload', confirmed: 'yes' }, task, active), /confirmation/);
  gateway.authorize({ name: 'run_exploit_payload', confirmed: true }, task, active);
});

test('arguments are validated per call; throwing and async validators fail closed', () => {
  const { catalog, gateway } = system();
  const task = createTask({ objective: 'Write a file', risk: LOW });
  const active = catalog.activate(task);
  denies(() => gateway.authorize({ name: 'write_file' }, task, active), /arguments/);
  gateway.authorize({ name: 'write_file', arguments: { path: 'notes.txt' } }, task, active);

  const throwing = new ToolGateway(new SkillCatalog(), [
    { name: 'boom', baseline: true, argumentValidator: () => { throw new Error('x'); } },
  ]);
  denies(() => throwing.authorize({ name: 'boom' }, task, []), /arguments/);
  assert.throws(
    () => new ToolGateway(new SkillCatalog(), [{ name: 'a', baseline: true, argumentValidator: async () => true }]),
    /synchronous/,
  );
});

test('unknown tool is denied; construction invariants fail closed', () => {
  const { gateway } = system();
  denies(
    () => gateway.authorize({ name: 'new_sensitive_tool' }, createTask({ objective: '', risk: CRITICAL }), []),
    /Unknown tool/,
  );
  assert.throws(() => new ToolGateway(new SkillCatalog(), [{ name: 'new_sensitive_tool' }]), /no owning skill/);
  assert.throws(
    () => new ToolGateway(new SkillCatalog([createSkill({ name: 'broken', tools: ['ghost_tool'] })]), []),
    /unknown tool/,
  );
  assert.throws(
    () => new ToolGateway(
      new SkillCatalog([createSkill({ name: 'a', tools: ['t'] }), createSkill({ name: 'b', tools: ['t'] })]),
      [{ name: 't' }],
    ),
    /multiple owners/,
  );
  assert.throws(
    () => new ToolGateway(new SkillCatalog([createSkill({ name: 'a', tools: ['t'] })]), [{ name: 't', baseline: true }]),
    /must not be skill-owned/,
  );
});

test('forged activation is rejected; task risk is required', () => {
  const { gateway } = system();
  const forged = { skill: createSkill({ name: 'forged', tools: ['dump_stack'] }), reasons: new Set(['explicit_skill']) };
  denies(() => gateway.exposedTools([forged]), /not valid/);
  assert.throws(() => createTask({ objective: 'x' }), /invalid risk level/);
});

test('exposedTools(task) drops activations that do not match the task', () => {
  const { catalog, gateway } = system();
  const debugTask = createTask({ objective: 'debug this', risk: LOW });
  const stale = catalog.activate(debugTask);
  const other = createTask({ objective: 'read docs', risk: LOW });
  assert.ok(!gateway.exposedTools(stale, other).has('dump_stack'));
  assert.ok(gateway.exposedTools(stale, debugTask).has('dump_stack'));
});

test('example policy covers every builtin tool and loads', () => {
  const policy = JSON.parse(readFileSync(join(ROOT, 'docs/skill-gateway.example.json'), 'utf8'));
  const { gateway } = gatewayFromPolicy(policy);
  assert.equal(gateway.policyNames().length, 14);
});

test('policy field types are rejected at load time so typos cannot widen access', () => {
  for (const key of ['tools', 'triggers', 'capabilities', 'tags']) {
    assert.throws(
      () => createSkill({ name: 'editor', [key]: 'edit' }),
      new RegExp(`${key} .* must be an array of strings`),
      key,
    );
    assert.throws(
      () => createSkill({ name: 'editor', [key]: ['ok', 7] }),
      new RegExp(`${key} .* must be an array of strings`),
      key,
    );
  }
  assert.throws(() => createSkill({ name: 'editor', always: 'yes' }), /always .* must be a boolean/);
  assert.throws(
    () => createToolPolicy({ name: 'fs_write', requiresConfirmation: 'true' }),
    /requiresConfirmation .* must be a boolean/,
  );
  assert.throws(() => createToolPolicy({ name: 'fs_write', baseline: 'true' }), /baseline .* must be a boolean/);
  assert.doesNotThrow(() => createSkill({ name: 'editor' }));
  assert.doesNotThrow(() => createToolPolicy({ name: 'fs_write' }));
});

test('policy keys are validated so a misspelled key cannot drop a restriction', () => {
  const base = JSON.parse(readFileSync(join(ROOT, 'docs/skill-gateway.example.json'), 'utf8'));
  const badTool = {
    ...base,
    tools: base.tools.map((t) => (t.name === 'process_exec' ? { ...t, requireConfirmation: true } : t)),
  };
  assert.throws(() => gatewayFromPolicy(badTool), /unknown tool key/);

  const badSkill = {
    ...base,
    skills: base.skills.map((s) => (s.name === 'editor' ? { ...s, trigger: ['edit'] } : s)),
  };
  assert.throws(() => gatewayFromPolicy(badSkill), /unknown skill key/);

  assert.throws(() => gatewayFromPolicy({ ...base, skils: [] }), /unknown policy key/);
  assert.throws(
    () => gatewayFromPolicy({ ...base, task: { ...base.task, skill_tag: [] } }),
    /unknown task key/,
  );
});

test('policy keys that the runtime never honors are rejected instead of ignored', () => {
  const base = JSON.parse(readFileSync(join(ROOT, 'docs/skill-gateway.example.json'), 'utf8'));
  const withTemplate = {
    ...base,
    skills: base.skills.map((s) => (s.name === 'editor' ? { ...s, promptTemplate: 'use terse output' } : s)),
  };
  assert.throws(() => gatewayFromPolicy(withTemplate), /unknown skill key/);

  const withValidator = {
    ...base,
    tools: base.tools.map((t) => (t.name === 'process_exec' ? { ...t, argumentValidator: () => false } : t)),
  };
  assert.throws(() => gatewayFromPolicy(withValidator), /unknown tool key/);
});

test('task defaults are typed and an explicit null task is rejected', () => {
  const base = JSON.parse(readFileSync(join(ROOT, 'docs/skill-gateway.example.json'), 'utf8'));
  assert.throws(() => gatewayFromPolicy({ ...base, task: null }), /task must be a JSON object/);
  assert.throws(
    () => gatewayFromPolicy({ ...base, task: { ...base.task, skills: { editor: true } } }),
    /skills for the task policy must be an array of strings/,
  );
  assert.throws(
    () => gatewayFromPolicy({ ...base, task: { ...base.task, skill_tags: 'editor' } }),
    /skill_tags for the task policy must be an array of strings/,
  );
  assert.doesNotThrow(() => gatewayFromPolicy({ ...base, task: { skills: ['editor'], skill_tags: ['x'] } }));
  assert.doesNotThrow(() => gatewayFromPolicy({ ...base, task: undefined }));
});

// ---- runtime integration -------------------------------------------------------------------

function tempWs() {
  return makeTempDir('jjh-gateway-');
}

const policy = JSON.parse(readFileSync(join(ROOT, 'docs/skill-gateway.example.json'), 'utf8'));

function runtime(ws, script, extra = {}) {
  return createRuntime({
    workspaceRoot: ws,
    provider: 'mock',
    script,
    sessionPath: join(ws, 's.jsonl'),
    approvalPrompt: async () => 'allow_tool',
    skillPolicy: policy,
    risk: 'medium',
    ...extra,
  });
}

test('runtime: --skill-policy requires an explicit risk and a policy entry for every tool', () => {
  const ws = tempWs();
  assert.throws(() => runtime(ws, [], { risk: undefined }), (e) => e.code === 'RISK_REQUIRED');
  const partial = { ...policy, skills: [], tools: policy.tools.filter((t) => t.baseline) };
  assert.throws(() => runtime(ws, [], { skillPolicy: partial }), (e) => e.code === 'SKILL_POLICY_INCOMPLETE');
});

test('runtime: tools are exposed only for the skills the objective activates', async () => {
  const ws = tempWs();
  const rt = runtime(ws, [{ kind: 'stream', text: 'ok' }]);
  await rt.run({ text: 'summarize the repository' });
  const names = rt.inner.requests[0].tools.map((t) => t.name);
  assert.ok(names.includes('fs_read') && names.includes('jj_status'));
  assert.ok(!names.includes('fs_write') && !names.includes('process_exec'));

  const ws2 = tempWs();
  const rt2 = runtime(ws2, [{ kind: 'stream', text: 'ok' }]);
  await rt2.run({ text: 'please edit the readme' });
  const names2 = rt2.inner.requests[0].tools.map((t) => t.name);
  assert.ok(names2.includes('fs_write') && names2.includes('fs_edit'));
  assert.ok(!names2.includes('process_exec'));
});

test('runtime: a call to a tool that was never exposed is denied and logged, not executed', async () => {
  const ws = tempWs();
  const rt = runtime(ws, [
    { kind: 'stream', toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'x.txt', content: 'hi' }) }] },
    { kind: 'stream', text: 'done' },
  ]);
  const res = await rt.run({ text: 'summarize the repository' });
  assert.equal(res.ok, true);
  assert.equal(existsSync(join(ws, 'x.txt')), false);
  const result = rt.session.find('tool/result')[0].data;
  assert.equal(result.denied, true);
  assert.match(result.content, /was not unlocked for this task/);
  const decision = rt.session.find('permission/decision').find((e) => e.data.reason === 'skill_gateway');
  assert.equal(decision.data.tool, 'fs_write');
  assert.equal(validateReplay(rt.session.entries()).ok, true);
});

test('runtime: an activated skill lets the call through to the normal permission policy', async () => {
  const ws = tempWs();
  const rt = runtime(ws, [
    { kind: 'stream', toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'x.txt', content: 'hi' }) }] },
    { kind: 'stream', text: 'done' },
  ]);
  const res = await rt.run({ text: 'create x.txt' });
  assert.equal(res.ok, true);
  assert.equal(readFileSync(join(ws, 'x.txt'), 'utf8'), 'hi');
});

test('runtime: per-call risk and trusted confirmation are enforced after activation', async () => {
  const ws = tempWs();
  const low = runtime(ws, [{ kind: 'stream', text: 'ok' }], { risk: 'low' });
  await low.run({ text: 'create x.txt' });
  assert.ok(!low.inner.requests[0].tools.some((t) => t.name === 'fs_write'), 'skill minRisk MEDIUM hides fs_write at LOW');

  const undo = (extra) => runtime(tempWs(), [
    { kind: 'stream', toolCalls: [{ id: 'u1', name: 'jj_undo', argsRaw: '{}' }] },
    { kind: 'stream', text: 'done' },
  ], extra);
  const unconfirmed = undo({});
  await unconfirmed.run({ text: 'undo the last change' });
  const denied = unconfirmed.session.find('tool/result')[0].data;
  assert.equal(denied.denied, true);
  assert.match(denied.content, /requires trusted user confirmation/);
});

test('CLI: an empty, falsy, or incomplete --skill-policy is a typed usage error', async () => {
  const ws = tempWs();
  const example = join(ROOT, 'docs/skill-gateway.example.json');

  const captureIo = () => {
    const out = [];
    const err = [];
    return {
      io: {
        stdout: { write: (s) => out.push(s) },
        stderr: { write: (s) => err.push(s) },
        stdin: { isTTY: false },
      },
      stdoutText: () => out.join(''),
    };
  };
  const runCli = async (args) => {
    const cap = captureIo();
    const exit = await main(args, cap.io);
    const lines = cap.stdoutText().trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { exit, code: lines.find((l) => l.type === 'error')?.code };
  };

  // Missing risk: usage error, not a run error.
  const noRisk = await runCli([
    'run', 'edit the readme', '--provider', 'mock',
    '--skill-policy', example, '--workspace', ws, '--session', join(ws, 's.jsonl'), '--json',
  ]);
  assert.equal(noRisk.exit, 2);
  assert.equal(noRisk.code, 'RISK_REQUIRED');

  // Empty value must not silently disable the gateway.
  const empty = await runCli([
    'run', 'edit the readme', '--provider', 'mock',
    '--skill-policy', '', '--risk', 'medium',
    '--workspace', ws, '--session', join(ws, 's2.jsonl'), '--json',
  ]);
  assert.equal(empty.exit, 2);
  assert.equal(empty.code, 'SKILL_POLICY_INVALID');

  // A policy file whose JSON is null must still reach policy validation.
  const nullPolicy = join(ws, 'null-policy.json');
  writeFileSync(nullPolicy, 'null', 'utf8');
  const nullResult = await runCli([
    'run', 'edit the readme', '--provider', 'mock',
    '--skill-policy', nullPolicy, '--risk', 'medium',
    '--workspace', ws, '--session', join(ws, 's3.jsonl'), '--json',
  ]);
  assert.equal(nullResult.exit, 2);
  assert.equal(nullResult.code, 'SKILL_POLICY_INVALID');

  // A skill that owns a tool with no policy entry is an incomplete policy.
  const unowned = join(ws, 'unowned.json');
  writeFileSync(
    unowned,
    JSON.stringify({
      ...policy,
      tools: policy.tools.filter((t) => t.name !== 'fs_write'),
    }),
    'utf8',
  );
  const incomplete = await runCli([
    'run', 'edit the readme', '--provider', 'mock',
    '--skill-policy', unowned, '--risk', 'medium',
    '--workspace', ws, '--session', join(ws, 's4.jsonl'), '--json',
  ]);
  assert.equal(incomplete.exit, 2);
  assert.equal(incomplete.code, 'SKILL_POLICY_INCOMPLETE');

  // An invalid risk level is a usage error.
  const badRisk = await runCli([
    'run', 'edit the readme', '--provider', 'mock',
    '--skill-policy', example, '--risk', 'sideways',
    '--workspace', ws, '--session', join(ws, 's5.jsonl'), '--json',
  ]);
  assert.equal(badRisk.exit, 2);
  assert.equal(badRisk.code, 'RISK_INVALID');
});
