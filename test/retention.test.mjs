// Retention policy wiring: validated windows, env/CLI overrides, and scrub reporting the applied policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './tmp-helper.mjs';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  applyRetention,
  DAY_MS,
  DEFAULT_RETENTION_DAYS,
  HOSTED_PIN_CAP_DAYS,
  RETENTION,
  RetentionPolicyError,
  resolveRetentionPolicy,
} from '../src/session/retention.mjs';
import { DERIVE_VERSION } from '../src/session/derive.mjs';
import { Config } from '../src/runtime/config.mjs';
import { main } from '../src/cli/main.mjs';

const CREATED = Date.parse('2026-01-01T00:00:00.000Z');
const ts = (days) => new Date(CREATED + days * DAY_MS).toISOString();
const header = {
  type: 'header',
  version: 1,
  deriveVersion: DERIVE_VERSION,
  promptTemplateVersion: 'jjh-prompt-1',
  sessionId: 's1',
  createdAt: new Date(CREATED).toISOString(),
  workspaceRoot: '/tmp/ws',
  model: 'mock',
  pinned: false,
  toolsHash: 'th',
};
// One raw stream at day 35: kept by the 7d default, scrubbed by a 1d window (checked at day 40).
const streamEvent = { seq: 1, ts: ts(35), type: 'llm/stream', data: { assistant: { text: 'a' }, rawStream: [{ type: 'text_delta', text: 'x' }] } };

test('retention policy: defaults match D1 and resolve to milliseconds', () => {
  assert.deepEqual(DEFAULT_RETENTION_DAYS, { rawStreamDays: 7, toolResultDays: 30, skeletonDays: 365, pinDays: 90 });
  assert.equal(HOSTED_PIN_CAP_DAYS, 90);
  assert.equal(RETENTION.rawStreamMs, 7 * DAY_MS);
  assert.equal(RETENTION.toolResultMs, 30 * DAY_MS);
  assert.equal(RETENTION.skeletonMs, 365 * DAY_MS);
  assert.equal(RETENTION.pinMs, 90 * DAY_MS);
});

test('retention policy: an override changes only its window and is applied by applyRetention', () => {
  const policy = resolveRetentionPolicy({ rawStreamDays: 1 });
  assert.equal(policy.days.rawStreamDays, 1);
  assert.equal(policy.days.toolResultDays, 30);
  const entries = [header, streamEvent];
  assert.equal(applyRetention(entries, { now: CREATED + 40 * DAY_MS }).summary.scrubbedStreams, 0);
  const scrubbed = applyRetention(entries, { now: CREATED + 40 * DAY_MS, policy });
  assert.equal(scrubbed.summary.scrubbedStreams, 1);
  assert.deepEqual(scrubbed.summary.policy, policy.days);
});

test('retention policy: invalid input fails closed', () => {
  const bad = [
    [null, /JSON object/],
    [[], /JSON object/],
    [{ typoDays: 3 }, /unknown retention key/],
    [{ rawStreamDays: 0 }, /positive number of days/],
    [{ rawStreamDays: -1 }, /positive number of days/],
    [{ toolResultDays: 'thirty' }, /positive number of days/],
    [{ pinDays: HOSTED_PIN_CAP_DAYS + 1 }, /exceeds the 90d pin cap/],
    [{ rawStreamDays: 40 }, /rawStreamDays <= toolResultDays <= skeletonDays/],
    [{ skeletonDays: 10 }, /rawStreamDays <= toolResultDays <= skeletonDays/],
  ];
  for (const [input, pattern] of bad) {
    assert.throws(() => resolveRetentionPolicy(input), (err) => err instanceof RetentionPolicyError && pattern.test(err.message), JSON.stringify(input));
  }
});

test('retention policy: Config reads JJH_RETENTION_POLICY and rejects malformed JSON', () => {
  const defaults = Config.load({ env: {}, workspaceRoot: '/tmp/ws' }).retention;
  assert.deepEqual(defaults.days, DEFAULT_RETENTION_DAYS);

  const configured = Config.load({ env: { JJH_RETENTION_POLICY: '{"toolResultDays":14}' }, workspaceRoot: '/tmp/ws' });
  assert.equal(configured.retention.days.toolResultDays, 14);
  assert.equal(configured.retention.toolResultMs, 14 * DAY_MS);

  assert.throws(
    () => Config.load({ env: { JJH_RETENTION_POLICY: '{not json' }, workspaceRoot: '/tmp/ws' }),
    (err) => err instanceof RetentionPolicyError && /must be a JSON object/.test(err.message),
  );
});

test('retention policy: JJH_RETENTION_POLICY edge values (empty, non-object JSON) behave deterministically', () => {
  const load = (JJH_RETENTION_POLICY) => Config.load({ env: { JJH_RETENTION_POLICY }, workspaceRoot: '/tmp/ws' });
  assert.deepEqual(load('').retention.days, DEFAULT_RETENTION_DAYS, 'empty string means unset');
  for (const raw of ['null', '[]', '"30"', '30', 'true']) {
    assert.throws(() => load(raw), (err) => err instanceof RetentionPolicyError && /must be a JSON object/.test(err.message), raw);
  }
  assert.throws(() => load('{"typoDays":3}'), /unknown retention key/);
});

test('retention policy: scrub --retention applies the file windows and reports the policy', async () => {
  const dir = makeTempDir('jjh-retention-');
  try {
    const sessionPath = join(dir, 'session.jsonl');
    writeFileSync(sessionPath, [header, streamEvent].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const policyPath = join(dir, 'policy.json');
    writeFileSync(policyPath, JSON.stringify({ rawStreamDays: 1 }));
    const now = ts(40);

    const run = async (args) => {
      const out = [];
      const err = [];
      const io = { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) }, stdin: process.stdin };
      const code = await main(args, io);
      return { code, out: out.join(''), err: err.join('') };
    };

    const ok = await run(['scrub', sessionPath, '--now', now, '--retention', policyPath, '--json']);
    assert.equal(ok.code, 0, ok.err);
    const report = JSON.parse(ok.out.trim());
    assert.equal(report.summary.scrubbedStreams, 1);
    assert.equal(report.summary.policy.rawStreamDays, 1);
    assert.equal(report.summary.policy.toolResultDays, 30);

    const badPath = join(dir, 'bad.json');
    writeFileSync(badPath, JSON.stringify({ rawStreamDays: 0 }));
    const rejected = await run(['scrub', sessionPath, '--now', now, '--retention', badPath]);
    assert.equal(rejected.code, 1);
    assert.match(rejected.err, /positive number of days/);

    const missing = await run(['scrub', sessionPath, '--now', now, '--retention', join(dir, 'nope.json')]);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /file not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
