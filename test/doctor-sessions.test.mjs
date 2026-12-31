// jj-bin fail-loud, `jjh doctor`, and `jjh sessions` (list/inspect/validate/prune). Offline and deterministic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeTempDir } from './tmp-helper.mjs';
import { Config } from '../src/runtime/config.mjs';
import { checkApiKey, checkDocker, checkJj, checkModel, checkNode, checkSessionDir, runDoctor } from '../src/runtime/doctor.mjs';
import { SessionLog } from '../src/session/log.mjs';
import { inspectSession, listSessions, pruneSessions, validateSessions } from '../src/session/inventory.mjs';
import { resolveRetentionPolicy } from '../src/session/retention.mjs';
import { main } from '../src/cli/main.mjs';

function captureIo() {
  const out = [];
  const err = [];
  return {
    io: { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) }, stdin: { isTTY: false } },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

// --- jj binary resolution --------------------------------------------------------------------

test('jj-bin: an explicit path that does not exist fails loudly instead of falling back to PATH', () => {
  assert.throws(() => Config.load({ jjBin: '/nope/jj', env: {} }), { code: 'JJ_BIN_NOT_FOUND', message: /--jj-bin points at \/nope\/jj/ });
  assert.throws(() => Config.load({ env: { JJH_JJ_BIN: '/nope/jj' } }), { code: 'JJ_BIN_NOT_FOUND', message: /JJH_JJ_BIN/ });
});

test('jj-bin: explicit option wins over env, bare names and existing paths are accepted, default stays jj', () => {
  const real = process.execPath;
  assert.equal(Config.load({ jjBin: real, env: { JJH_JJ_BIN: '/nope/jj' } }).jjBin, real);
  assert.equal(Config.load({ jjBin: 'jj-nightly', env: {} }).jjBin, 'jj-nightly');
  assert.equal(Config.load({ env: { JJH_JJ_BIN: real } }).jjBin, real);
  assert.equal(Config.load({ env: {} }).jjBin, 'jj');
});

test('jj-bin: lenient loading (doctor, sessions) does not throw on a missing path', () => {
  assert.equal(Config.load({ jjBin: '/nope/jj', lenientJjBin: true, env: {} }).jjBin, '/nope/jj');
});

test('jj-bin: CLI run exits 2 with a clear message before any session exists', async () => {
  const dir = makeTempDir('jjh-jjbin-');
  const cap = captureIo();
  const code = await main(['run', 'hi', '--provider', 'mock', '--workspace', dir, '--jj-bin', '/nope/jj', '--session-dir', join(dir, 's')], cap.io);
  assert.equal(code, 2);
  assert.match(cap.stderr(), /--jj-bin points at \/nope\/jj/);
});

// --- doctor ----------------------------------------------------------------------------------

const cfg = (extra = {}) => Config.load({ workspaceRoot: makeTempDir('jjh-doctor-'), env: {}, lenientJjBin: true, ...extra });
const runOk = (stdout) => () => ({ status: 0, stdout, stderr: '' });

test('doctor: node version gate', () => {
  assert.equal(checkNode('24.1.0').status, 'ok');
  assert.equal(checkNode('22.9.0').status, 'fail');
});

test('doctor: jj present, missing and broken', () => {
  assert.deepEqual(checkJj(cfg(), runOk('jj 0.48.0\n')), { name: 'jj', status: 'ok', detail: 'jj: jj 0.48.0' });
  const missing = checkJj(cfg({ jjBin: '/nope/jj' }), () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('x'), { code: 'ENOENT' }) }));
  assert.equal(missing.status, 'fail');
  assert.match(missing.detail, /not found/);
  assert.equal(checkJj(cfg(), () => ({ status: 3, stdout: '', stderr: 'boom' })).status, 'fail');
});

test('doctor: docker is a warning unless the docker sandbox is selected', () => {
  const down = () => ({ status: 1, stdout: '', stderr: 'no daemon' });
  assert.equal(checkDocker(cfg(), down).status, 'warn');
  assert.equal(checkDocker(cfg({ sandbox: 'docker' }), down).status, 'fail');
  assert.equal(checkDocker(cfg(), runOk('29.1.0\n')).status, 'ok');
});

test('doctor: session dir writable, missing-but-creatable, and unwritable', () => {
  const dir = makeTempDir('jjh-sd-');
  assert.equal(checkSessionDir(cfg({ sessionDir: dir })).status, 'ok');
  assert.equal(checkSessionDir(cfg({ sessionDir: join(dir, 'new') })).status, 'ok');
  assert.equal(checkSessionDir(cfg({ sessionDir: dir }), () => { throw new Error('EACCES'); }).status, 'fail');
});

test('doctor: api key checks report source, never leak the key, and only go online on request', async () => {
  const mock = cfg({ provider: 'mock' });
  assert.equal((await checkApiKey(mock)).status, 'skip');
  const keyless = cfg({ provider: 'openai' });
  const keylessRes = await checkApiKey(keyless);
  assert.equal(keylessRes.status, 'fail');
  assert.match(keylessRes.detail, /OPENAI_API_KEY or JJH_API_KEY/);

  const secret = 'sk-doctor-secret-123456';
  const withKey = cfg({ provider: 'openai', apiKey: secret });
  let calls = 0;
  const present = await checkApiKey(withKey, { fetchImpl: () => { calls++; } });
  assert.equal(present.status, 'ok');
  assert.match(present.detail, /present \(--api-key\)/);
  assert.ok(!present.detail.includes(secret));
  assert.equal(calls, 0, 'offline check makes no request');

  const seen = [];
  const fetchStatus = (status) => async (url, init) => { seen.push({ url, init }); return { status, ok: status >= 200 && status < 300 }; };
  const accepted = await checkApiKey(withKey, { online: true, fetchImpl: fetchStatus(200) });
  assert.equal(accepted.status, 'ok');
  assert.match(accepted.detail, /\(--api-key\)/);
  assert.equal(seen[0].url, 'https://api.openai.com/v1/models');
  assert.equal(seen[0].init.headers.authorization, `Bearer ${secret}`);
  const rejected = await checkApiKey(withKey, { online: true, fetchImpl: fetchStatus(401) });
  assert.equal(rejected.status, 'fail');
  assert.match(rejected.detail, /\(--api-key\)/);
  assert.ok(!JSON.stringify(rejected).includes(secret));
  assert.equal((await checkApiKey(withKey, { online: true, fetchImpl: fetchStatus(500) })).status, 'warn');
  assert.equal((await checkApiKey(withKey, { online: true, fetchImpl: async () => { throw new Error('offline'); } })).status, 'warn');

  const anthropic = cfg({ provider: 'anthropic', apiKey: secret });
  await checkApiKey(anthropic, { online: true, fetchImpl: fetchStatus(200) });
  assert.equal(seen.at(-1).url, 'https://api.anthropic.com/v1/models');
  assert.equal(seen.at(-1).init.headers['x-api-key'], secret);

  const veniceEnv = cfg({ provider: 'venice', env: { PATH: '/usr/bin', HOME: '/tmp', JJH_API_KEY: 'sk-other', VENICE_API_KEY: secret } });
  const veniceOffline = await checkApiKey(veniceEnv);
  assert.equal(veniceOffline.status, 'ok');
  assert.match(veniceOffline.detail, /present \(VENICE_API_KEY\)/);
  assert.ok(!veniceOffline.detail.includes(secret));
  const veniceOnline = await checkApiKey(veniceEnv, { online: true, fetchImpl: fetchStatus(200) });
  assert.equal(veniceOnline.status, 'ok');
  assert.match(veniceOnline.detail, /\(VENICE_API_KEY\)/);
  assert.equal(seen.at(-1).url, 'https://api.venice.ai/api/v1/models');
  assert.equal(seen.at(-1).init.headers.authorization, `Bearer ${secret}`);

  const fallbackEnv = cfg({ provider: 'venice', env: { PATH: '/usr/bin', HOME: '/tmp', JJH_API_KEY: secret } });
  const fallbackOffline = await checkApiKey(fallbackEnv);
  assert.equal(fallbackOffline.status, 'ok');
  assert.match(fallbackOffline.detail, /present \(JJH_API_KEY\)/);
  assert.ok(!fallbackOffline.detail.includes(secret));
});

test('doctor: model check fails only for anthropic without a model', () => {
  assert.equal(checkModel(cfg({ provider: 'mock' })).status, 'skip');
  assert.equal(checkModel(cfg({ provider: 'openai' })).detail, 'gpt-4o-mini');
  assert.equal(checkModel(cfg({ provider: 'venice' })).detail, 'deepseek-v4-1-flash-1017-uncensored');
  assert.equal(checkModel(cfg({ provider: 'anthropic', model: 'm-x' })).status, 'ok');
  const missing = checkModel(cfg({ provider: 'anthropic' }));
  assert.equal(missing.status, 'fail');
  assert.match(missing.detail, /JJH_MODEL/);
});

test('doctor: overall ok is false only when a check fails', async () => {
  const good = await runDoctor(cfg(), { run: runOk('jj 0.48.0'), nodeVersion: '24.0.0' });
  assert.equal(good.ok, true);
  const bad = await runDoctor(cfg(), { run: () => ({ status: 1, stdout: '', stderr: 'x' }), nodeVersion: '24.0.0' });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.checks.filter((c) => c.status === 'fail').map((c) => c.name), ['jj']);
});

test('doctor: CLI reports a missing jj binary with exit 1 and valid --json', async () => {
  const dir = makeTempDir('jjh-doctor-cli-');
  const cap = captureIo();
  const code = await main(['doctor', '--workspace', dir, '--jj-bin', '/nope/jj', '--session-dir', join(dir, 's'), '--json'], cap.io);
  assert.equal(code, 1);
  const report = JSON.parse(cap.stdout());
  assert.equal(report.ok, false);
  assert.equal(report.checks.find((c) => c.name === 'jj').status, 'fail');
});

// --- sessions --------------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00.000Z');

function writeSession(dir, { name, at = T0, workspaceRoot = '/ws', seal = true, pinned = false }) {
  const path = join(dir, `${name}.jsonl`);
  const log = SessionLog.create({ path, workspaceRoot, pinned, now: () => new Date(at), redact: (v) => v });
  log.append('system', { text: 'sys', templateVersion: log.header.promptTemplateVersion });
  log.append('user/input', { text: 'hello' });
  log.append('llm/stream', {
    assistant: { text: '', toolCalls: [{ id: 'c1', name: 'fs_read', argsRaw: '{}' }] },
    rawStream: [{ type: 'text_delta', text: 'x' }],
  });
  log.append('tool/call', { toolCallId: 'c1', name: 'fs_read', argsRaw: '{}' });
  log.append('tool/result', { toolCallId: 'c1', name: 'fs_read', content: 'FILE BODY', isError: false });
  log.append('llm/stream', { assistant: { text: 'done' } });
  if (seal) log.seal();
  return path;
}

function fixtureDir() {
  const dir = makeTempDir('jjh-sessions-');
  writeSession(dir, { name: 'old', at: T0 });
  writeSession(dir, { name: 'new', at: T0 + 90 * DAY, workspaceRoot: '/other' });
  return dir;
}

test('sessions: list is newest first, filterable by age and workspace, and shows corrupt files', () => {
  const dir = fixtureDir();
  const now = T0 + 95 * DAY;
  assert.deepEqual(listSessions(dir, { now }).map((r) => r.file), ['new.jsonl', 'old.jsonl']);
  assert.deepEqual(listSessions(dir, { now, olderThanDays: 30 }).map((r) => r.file), ['old.jsonl']);
  assert.deepEqual(listSessions(dir, { now, workspaceRoot: '/other' }).map((r) => r.file), ['new.jsonl']);
  assert.deepEqual(listSessions(join(dir, 'missing')), []);
  writeSession(dir, { name: 'open', at: T0, seal: false });
  assert.equal(listSessions(dir).find((r) => r.file === 'open.jsonl').sealed, false);
  const bad = join(dir, 'broken.jsonl');
  writeFileSync(bad, 'not json\n');
  assert.ok(listSessions(dir).find((r) => r.file === 'broken.jsonl').error);
});

test('sessions: inspect reports counts, tool usage and validation', () => {
  const dir = fixtureDir();
  const info = inspectSession(join(dir, 'old.jsonl'));
  assert.equal(info.sealed, true);
  assert.equal(info.eventTypes['tool/result'], 1);
  assert.deepEqual(info.tools, { fs_read: 1 });
  assert.equal(info.validation.ok, true);
});

test('sessions: prune is a dry run by default and leaves files byte-identical', () => {
  const dir = fixtureDir();
  const before = readFileSync(join(dir, 'old.jsonl'), 'utf8');
  const policy = resolveRetentionPolicy();
  const results = pruneSessions(dir, { policy, now: T0 + 95 * DAY });
  assert.equal(results.find((r) => r.file === 'old.jsonl').action, 'would-scrub');
  assert.equal(results.find((r) => r.file === 'new.jsonl').action, 'unchanged');
  assert.equal(readFileSync(join(dir, 'old.jsonl'), 'utf8'), before);
});

test('sessions: prune --apply scrubs bodies, stamps the header, stays structurally valid and is idempotent', () => {
  const dir = fixtureDir();
  const policy = resolveRetentionPolicy();
  const now = T0 + 95 * DAY;
  const results = pruneSessions(dir, { policy, now, apply: true });
  assert.equal(results.find((r) => r.file === 'old.jsonl').action, 'scrubbed');
  const text = readFileSync(join(dir, 'old.jsonl'), 'utf8');
  assert.ok(!text.includes('FILE BODY'));
  assert.match(text.split('\n')[0], /"retentionScrubbedAt"/);
  assert.equal(readFileSync(join(dir, 'new.jsonl'), 'utf8').includes('FILE BODY'), true, 'recent session untouched');

  assert.deepEqual(validateSessions(dir).map((r) => [r.file, r.ok]), [['new.jsonl', true], ['old.jsonl', true]]);
  const again = pruneSessions(dir, { policy, now: now + 5 * DAY, apply: true });
  assert.equal(again.find((r) => r.file === 'old.jsonl').action, 'unchanged');
});

test('sessions: prune skips unsealed logs unless asked, and honors a pinned session within its pin window', () => {
  const dir = makeTempDir('jjh-prune-');
  writeSession(dir, { name: 'open', at: T0, seal: false });
  writeSession(dir, { name: 'pinned', at: T0, pinned: true });
  const policy = resolveRetentionPolicy();
  const now = T0 + 60 * DAY;
  const skipped = pruneSessions(dir, { policy, now });
  assert.equal(skipped.find((r) => r.file === 'open.jsonl').action, 'skipped');
  assert.equal(skipped.find((r) => r.file === 'pinned.jsonl').action, 'unchanged');
  const included = pruneSessions(dir, { policy, now, includeUnsealed: true });
  assert.equal(included.find((r) => r.file === 'open.jsonl').action, 'would-scrub');
});

test('sessions: validate flags a tampered log', () => {
  const dir = fixtureDir();
  const path = join(dir, 'old.jsonl');
  const lines = readFileSync(path, 'utf8').split('\n');
  lines.splice(3, 1);
  writeFileSync(path, lines.join('\n'));
  const report = validateSessions(dir).find((r) => r.file === 'old.jsonl');
  assert.equal(report.ok, false);
  assert.equal(report.scrubbed, false);
});

test('sessions CLI: list/inspect/validate/prune over --session-dir with strict exit codes', async () => {
  const dir = fixtureDir();
  const run = async (...args) => {
    const cap = captureIo();
    const code = await main(['sessions', ...args, '--session-dir', dir, '--now', new Date(T0 + 95 * DAY).toISOString()], cap.io);
    return { code, out: cap.stdout(), err: cap.stderr() };
  };

  const list = await run('list', '--json');
  assert.equal(list.code, 0);
  assert.equal(JSON.parse(list.out).sessions.length, 2);

  const inspect = await run('inspect', 'old', '--json');
  assert.equal(inspect.code, 0);
  assert.equal(JSON.parse(inspect.out).validation.ok, true);

  assert.equal((await run('inspect', 'does-not-exist')).code, 2);
  assert.equal((await run('bogus')).code, 2);

  const dry = await run('prune', '--json');
  assert.equal(JSON.parse(dry.out).applied, false);
  assert.ok(readFileSync(join(dir, 'old.jsonl'), 'utf8').includes('FILE BODY'));

  const applied = await run('prune', '--apply');
  assert.equal(applied.code, 0);
  assert.match(applied.out, /pruned 1 of 2 session/);
  assert.equal((await run('validate')).code, 0);
});
