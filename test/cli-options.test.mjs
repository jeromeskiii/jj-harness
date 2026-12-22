// Unit tests for CLI argument handling and API-key resolution. These exercise the pure functions directly
// (no runtime, no session files); end-to-end behavior lives in loop.e2e.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';

import { CliError, EXIT, assertKnownOptions, assertNoStrayFlags, parseArgs, redactText } from '../src/cli/main.mjs';
import { Config } from '../src/runtime/config.mjs';

const usageError = (fn) => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof CliError, `expected CliError, got ${err}`);
    assert.equal(err.exit, EXIT.USAGE);
    assert.equal(err.code, 'CLI_USAGE');
    return err.message;
  }
  assert.fail('expected a usage error');
};

test('parseArgs: value forms, valueless options and repeatables', () => {
  const opts = parseArgs(['run', 'hi', '--session', 'a.jsonl', '--workspace=/w', '--yes=false', '--json']);
  assert.deepEqual(opts._, ['run', 'hi']);
  assert.equal(opts.session, 'a.jsonl');
  assert.equal(opts.workspace, '/w');
  assert.equal(opts.yes, false, 'boolean accepts =false');
  assert.equal(opts.json, true);

  // A value option with no value, or followed by another option, is stored as true (rejected later).
  const bare = parseArgs(['--max-steps', '--yes', '--api-key']);
  assert.equal(bare['max-steps'], true);
  assert.equal(bare.yes, true);
  assert.equal(bare['api-key'], true);

  assert.deepEqual(parseArgs(['--pin', 'a', '--pin=b']).pin, ['a', 'b']);
  assert.deepEqual(parseArgs(['--pin']).pin, [true], 'a bare repeatable is [true]');

  // A single-dash token is a value for the preceding option, not a new option.
  assert.equal(parseArgs(['--api-key', '-sk-abc'])['api-key'], '-sk-abc');
});

test('parseArgs: -- makes the rest literal and records where it started', () => {
  const opts = parseArgs(['run', '--provider', 'mock', '--', '-fix', '--json', 'x']);
  assert.deepEqual(opts._, ['run', '-fix', '--json', 'x']);
  assert.equal(opts.provider, 'mock');
  assert.equal(opts.json, undefined, 'options after -- are not parsed');
  assert.equal(opts.literalFrom, 1);
  assert.equal(Object.keys(opts).includes('literalFrom'), false, 'literalFrom must stay non-enumerable');

  assert.equal(parseArgs(['--', 'a']).literalFrom, 0);
  assert.equal(parseArgs(['run', 'a']).literalFrom, undefined);
  assert.deepEqual(parseArgs(['run', '--']).literalFrom, 1);
  assert.deepEqual(parseArgs(['run', '--'])._, ['run']);
});

test('parseArgs: hostile option names cannot pollute prototypes or smuggle state', () => {
  const opts = parseArgs(['--__proto__=x', '--constructor=y', '--literalFrom=7', '--=z']);
  assert.equal(Object.getPrototypeOf(opts), Object.prototype);
  assert.equal({}.x, undefined);
  assert.equal(Object.keys(opts).includes('__proto__'), false);
  assert.ok(Object.keys(opts).includes('constructor'));
  // A user-supplied --literalFrom must not be able to widen the literal region.
  assert.equal(Object.getOwnPropertyDescriptor(opts, 'literalFrom').enumerable, true);
  for (const name of ['constructor', 'literalFrom', '']) {
    assert.match(usageError(() => assertKnownOptions({ _: [], [name]: 'v' })), new RegExp(`unknown option --${name}`));
  }
});

test('assertKnownOptions: accepts every documented option shape', () => {
  assert.doesNotThrow(() => assertKnownOptions(parseArgs([
    'run', 'x', '--provider', 'mock', '--workspace', '.', '--session-dir', 's', '--max-steps', '3', '--yes',
    '--pin', 'a', '--require-tool', 'jj_status', '--verify-argv', '["node","-v"]', '--json', '--retention',
  ])));
  assert.doesNotThrow(() => assertKnownOptions({ _: [], goal: '' }), 'an empty goal is harmless');
  assert.doesNotThrow(() => assertKnownOptions({ _: [], 'api-key': '' }), 'an empty key is handled by the key guard');
});

test('assertKnownOptions: unknown options are named without echoing their value', () => {
  const message = usageError(() => assertKnownOptions(parseArgs(['--apikey=sk-livesecret0123456789'])));
  assert.match(message, /unknown option --apikey/);
  assert.doesNotMatch(message, /livesecret/);
  assert.match(usageError(() => assertKnownOptions(parseArgs(['--workspce', '/x']))), /--workspce/);
  assert.match(usageError(() => assertKnownOptions(parseArgs(['--grant', 'fs_write']))), /unknown option --grant/);
});

test('assertKnownOptions: valueless value options and repeatables are rejected, except --retention', () => {
  for (const name of ['workspace', 'session', 'provider', 'api-key', 'max-steps', 'verify-argv', 'script', 'now', 'out']) {
    assert.match(usageError(() => assertKnownOptions({ _: [], [name]: true })), new RegExp(`--${name} requires a value`), name);
  }
  assert.doesNotThrow(() => assertKnownOptions({ _: [], retention: true }), '--retention reports its own message later');
  for (const pin of [[true], ['a', true], [true, 'a']]) {
    assert.match(usageError(() => assertKnownOptions({ _: [], pin })), /--pin requires a value/);
  }
  assert.match(usageError(() => assertKnownOptions({ _: [], 'require-tool': [true] })), /--require-tool requires a value/);
  assert.doesNotThrow(() => assertKnownOptions({ _: [], pin: ['a', 'b'] }));
});

test('assertKnownOptions: empty values are rejected only for options whose consumers test truthiness', () => {
  for (const name of ['verify-argv', 'verifyArgv', 'exec-allowlist', 'script']) {
    assert.match(usageError(() => assertKnownOptions({ _: [], [name]: '' })), new RegExp(`--${name} requires a non-empty value`), name);
    assert.doesNotThrow(() => assertKnownOptions({ _: [], [name]: ' ' }), `${name}: whitespace is handled by the consumer`);
  }
  assert.match(usageError(() => assertKnownOptions(parseArgs(['--verify-argv=']))), /non-empty/);
});

test('assertNoStrayFlags: flag-shaped single-dash tokens are rejected', () => {
  for (const arg of ['-y', '-api-key', '-apikey=sk-x', '-k=', '--x', '\u2014yes', '\u2013k', '\u2212v', '\u2010y', '-k=a\nb', '-A', '-a_b-c']) {
    assert.match(usageError(() => assertNoStrayFlags({ _: ['run', arg] })), /unexpected argument/, JSON.stringify(arg));
  }
});

test('assertNoStrayFlags: ordinary prompts that start with a dash are accepted', () => {
  for (const arg of ['- list files', '-5 is negative', '-fix the bug', '-1', '-', '\u2014 summarize this', 'a-b', '', '-\u00e9t\u00e9', '- ', '-k =v']) {
    assert.doesNotThrow(() => assertNoStrayFlags({ _: ['run', arg] }), JSON.stringify(arg));
  }
});

test('assertNoStrayFlags: command slot, -- region and error text', () => {
  assert.doesNotThrow(() => assertNoStrayFlags({ _: ['-weird'] }), 'index 0 is the command, validated elsewhere');
  assert.doesNotThrow(() => assertNoStrayFlags(parseArgs(['run', '--', '-y', '-api-key'])), 'after -- is literal');
  assert.throws(() => assertNoStrayFlags(parseArgs(['run', '-y', '--', '-ok'])), CliError, 'before -- is checked');
  assert.doesNotThrow(() => assertNoStrayFlags({ _: ['run'] }));
  assert.doesNotThrow(() => assertNoStrayFlags({ _: [] }));

  const message = usageError(() => assertNoStrayFlags({ _: ['run', '-apikey=sk-livesecret0123456789'] }));
  assert.match(message, /unexpected argument -apikey/);
  assert.doesNotMatch(message, /livesecret/, 'the value after = is never echoed');
});

test('Config.load apiKey: explicit blanks stay blank, env blanks fall through', () => {
  const load = (options, env = {}) => Config.load({ env: { PATH: '/usr/bin', HOME: '/tmp', ...env }, workspaceRoot: '/tmp/ws', ...options }).apiKey;

  assert.equal(load({ provider: 'openai', apiKey: 'k1' }, { JJH_API_KEY: 'env' }), 'k1', 'explicit key wins');
  for (const blank of ['', ' ', '\t', ' \n ']) {
    assert.equal(load({ provider: 'openai', apiKey: blank }, { OPENAI_API_KEY: 'real' }), '', `explicit ${JSON.stringify(blank)} must not fall through to env`);
  }
  assert.equal(load({ provider: 'openai' }, { JJH_API_KEY: 'j', OPENAI_API_KEY: 'o' }), 'j', 'JJH_API_KEY beats the provider key');
  for (const blank of ['', ' ', '\t']) {
    assert.equal(load({ provider: 'openai' }, { JJH_API_KEY: blank, OPENAI_API_KEY: 'o' }), 'o', `blank JJH_API_KEY ${JSON.stringify(blank)} falls through`);
    assert.equal(load({ provider: 'anthropic' }, { JJH_API_KEY: blank, ANTHROPIC_API_KEY: 'a' }), 'a');
  }
  assert.equal(load({ provider: 'anthropic' }, { OPENAI_API_KEY: 'o' }), null, 'anthropic ignores the OpenAI key');
  assert.equal(load({ provider: 'openai' }, { OPENAI_API_KEY: '  ' }), null, 'all sources blank resolves to null');
  assert.equal(load({}, {}), null);
  assert.equal(load({ provider: 'openai' }, { OPENAI_API_KEY: ' padded ' }), ' padded ', 'a real key is not trimmed or altered');
});

test('redactText: option shapes and failure fallbacks', () => {
  // Non-string workspace/api-key options are ignored instead of reaching Config.load.
  assert.equal(redactText({ workspace: true, 'api-key': true }, 'plain text'), 'plain text');
  assert.equal(redactText({}, undefined), 'undefined');
  assert.equal(redactText({}, 42), '42');
  assert.match(redactText({}, 'Bearer abcdefgh12345678'), /Bearer \[REDACTED\]/);
  assert.equal(redactText({ 'api-key': 'plainsecret-98765' }, 'a plainsecret-98765 b plainsecret-98765'), 'a [REDACTED:secret] b [REDACTED:secret]');
});
