// CLI contract: help, replay usage, human run output, and smoke error reporting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { makeTempDir } from './tmp-helper.mjs';
import { main } from '../src/cli/main.mjs';

function captureIo() {
  const out = [];
  const err = [];
  return {
    io: {
      stdout: { write: (s) => out.push(s) },
      stderr: { write: (s) => err.push(s) },
      stdin: { isTTY: false },
    },
    stdoutText: () => out.join(''),
    stderrText: () => err.join(''),
  };
}

test('cli --help lists live run flags that the parser already accepts', async () => {
  const cap = captureIo();
  assert.equal(await main(['--help'], cap.io), 0);
  const help = cap.stdoutText();
  for (const flag of [
    '--model',
    '--base-url',
    '--api-key',
    '--no-seal',
    '--docker-image',
    '--max-continuations',
    '--skip-repair',
  ]) {
    assert.match(help, new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), flag);
  }
  assert.match(help, /run\/chat\/tui/, 'tui also requires --provider');
  assert.match(help, /blood/, 'allowlist help includes the real default commands');
  assert.doesNotMatch(help, /veniceRequired/, 'long flags keep a space before the description');
  assert.doesNotMatch(help, /--list-tools/);
});

test('cli --list-tools is an unknown option, not a silent no-op', async () => {
  const cap = captureIo();
  assert.equal(await main(['--list-tools'], cap.io), 2);
  assert.match(cap.stderrText() + cap.stdoutText(), /unknown option --list-tools/);
});

test('run --provider replay without --fixture is a usage error, not a TypeError', async () => {
  const ws = makeTempDir('jjh-replay-usage-');
  const cap = captureIo();
  const exit = await main(
    ['run', 'hello', '--provider', 'replay', '--workspace', ws, '--session-dir', join(ws, 'sessions'), '--json'],
    cap.io,
  );
  assert.equal(exit, 2);
  const text = cap.stdoutText() + cap.stderrText();
  assert.match(text, /--fixture/);
  assert.doesNotMatch(text, /includes/);
});

test('human run prints the session path on stderr and keeps the answer on stdout', async () => {
  const ws = makeTempDir('jjh-human-run-');
  const session = join(ws, 'session.jsonl');
  const cap = captureIo();
  const exit = await main(
    ['run', 'hello', '--provider', 'mock', '--workspace', ws, '--session', session],
    cap.io,
  );
  assert.equal(exit, 0, cap.stderrText());
  assert.equal(cap.stdoutText().trim(), 'ok');
  assert.match(cap.stderrText(), new RegExp(session.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('smoke --provider venice fails closed without a Venice key', async () => {
  const ws = makeTempDir('jjh-smoke-venice-');
  const saved = {
    JJH_API_KEY: process.env.JJH_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    VENICE_API_KEY: process.env.VENICE_API_KEY,
  };
  delete process.env.JJH_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.VENICE_API_KEY;
  try {
    const cap = captureIo();
    const exit = await main(
      ['smoke', '--provider', 'venice', '--workspace', ws, '--session-dir', join(ws, 'sessions'), '--json'],
      cap.io,
    );
    assert.equal(exit, 2);
    assert.match(cap.stdoutText() + cap.stderrText(), /VENICE_API_KEY|venice/i);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('smoke reports the live LLM error instead of an empty got string', async () => {
  const ws = makeTempDir('jjh-smoke-error-');
  const server = createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('unauthorized');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const cap = captureIo();
    const exit = await main(
      [
        'smoke',
        '--provider',
        'openai',
        '--api-key',
        'smoke-test-key',
        '--base-url',
        `http://127.0.0.1:${server.address().port}/v1`,
        '--max-attempts',
        '1',
        '--workspace',
        ws,
        '--session-dir',
        join(ws, 'sessions'),
        '--json',
      ],
      cap.io,
    );
    assert.equal(exit, 1);
    const report = JSON.parse(cap.stdoutText().trim().split('\n').at(-1));
    assert.equal(report.type, 'smoke');
    assert.equal(report.ok, false);
    assert.match(JSON.stringify(report.error ?? ''), /auth|401|LLM_/i);
    assert.equal(typeof report.sessionPath, 'string');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
