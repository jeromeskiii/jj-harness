// D2 secrets seam: pattern coverage for provider keys and private key material.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor } from '../src/runtime/config.mjs';

const { redactString } = createRedactor();

test('redaction: Anthropic keys (sk-ant-...) are redacted', () => {
  const key = 'sk-ant-api03-AbCdEf_0123456789-xyzXYZ';
  assert.equal(redactString(`key=${key} end`), 'key=[REDACTED:sk-key] end');
});

test('redaction: Stripe-style sk_/pk_/rk_ and hyphenated pk-/rk- keys are redacted', () => {
  for (const key of ['sk_live_abcdefgh12345678', 'pk_test_abcdefgh12345678', 'rk_live_abcdefgh12345678', 'pk-lf-0123456789abcdef0123', 'rk-0123456789abcdef0123']) {
    assert.equal(redactString(`x ${key} y`), 'x [REDACTED:api-key] y', key);
  }
});

test('redaction: short pk-/rk- lookalikes in ordinary text are left alone', () => {
  assert.equal(redactString('pk-id and rk-short and work-in-progress-branch-name'), 'pk-id and rk-short and work-in-progress-branch-name');
});

test('redaction: PEM private key blocks are redacted, including unterminated ones', () => {
  const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nKcwggSjAgEAAoIBAQC7\n';
  for (const kind of ['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'ENCRYPTED PRIVATE KEY']) {
    const block = `-----BEGIN ${kind}-----\n${body}-----END ${kind}-----`;
    assert.equal(redactString(`before\n${block}\nafter`), 'before\n[REDACTED:private-key]\nafter', kind);
  }
  assert.equal(redactString(`log: -----BEGIN PRIVATE KEY-----\n${body}`), 'log: [REDACTED:private-key]');
});

test('redaction: public key blocks are not private key material', () => {
  const pub = '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkq\n-----END PUBLIC KEY-----';
  assert.equal(redactString(pub), pub);
});

test('redaction: sk-/gh/AKIA/JWT prefixes inside ordinary words are left alone', () => {
  const text = 'task-scheduler-v2 disk-cleanup-job ask-question-flow risk-assessment-2 high_ghp_0123456789 fooAKIAIOSFODNN7EXAMPLE fooeyJabcdefgh.abcdefgh.abcdefgh';
  assert.equal(redactString(text), text);
  assert.equal(redactString('sk-proj-AbCdEf012345'), '[REDACTED:sk-key]');
  assert.equal(redactString('ghp_0123456789abcd'), '[REDACTED:github-token]');
  assert.equal(redactString('AKIAIOSFODNN7EXAMPLE'), '[REDACTED:aws-key]');
  assert.equal(redactString('eyJabcdefgh.abcdefgh.abcdefgh'), '[REDACTED:jwt]');
});

test('redaction: Venice API keys (current and legacy prefixes) are redacted', () => {
  const suffix = 'abcdefghijklmnopqrstuvwxyz0123456789ABCD';
  for (const key of [
    `VENICE_INFERENCE_KEY_${suffix}`,
    `VENICE_ADMIN_KEY_${suffix}`,
    `VENICE-INFERENCE-KEY-${suffix}`,
    `VENICE-ADMIN-KEY-${suffix}`,
  ]) {
    assert.equal(redactString(`key=${key} end`), 'key=[REDACTED:venice-key] end', key);
  }
  assert.equal(redactString('the venice-inference-key-is-not-a-key'), 'the venice-inference-key-is-not-a-key');
});

test('redaction: already-redacted text is stable', () => {
  const once = redactString('sk-ant-api03-AbCdEf012345 pk_live_abcdefgh12345678');
  assert.equal(redactString(once), once);
});
