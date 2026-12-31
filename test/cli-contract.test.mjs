// CLI contract: help, replay usage, human run output, and smoke error reporting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from './tmp-helper.mjs';
import { SessionLog } from '../src/session/log.mjs';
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

test('cli --help groups core options and --help --all lists every live run flag', async () => {
  const coreCap = captureIo();
  assert.equal(await main(['--help'], coreCap.io), 0);
  const coreHelp = coreCap.stdoutText();
  for (const flag of ['-h, --help', '--all', '--model', '--provider', '--output-format', '--permission-mode']) {
    assert.match(coreHelp, new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), flag);
  }
  assert.match(coreHelp, /jjh -h --all/);
  assert.doesNotMatch(coreHelp, /--docker-image/, 'advanced flags stay out of concise default help');
  assert.doesNotMatch(coreHelp, /--list-tools/);

  const fullCap = captureIo();
  assert.equal(await main(['--help', '--all'], fullCap.io), 0);
  const help = fullCap.stdoutText();
  for (const flag of [
    '--model',
    '--base-url',
    '--api-key',
    '--no-seal',
    '--docker-image',
    '--max-continuations',
    '--skip-repair',
    '--limit',
    '-h, --help',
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

test('cli -h aliases --help without masking unknown options or literal -- prompts', async () => {
  for (const argv of [['-h'], ['run', '-h'], ['sessions', '-h']]) {
    const cap = captureIo();
    assert.equal(await main(argv, cap.io), 0, argv.join(' '));
    assert.match(cap.stdoutText(), /Usage:/);
  }
  const bogus = captureIo();
  assert.equal(await main(['run', '-h', '--bogus'], bogus.io), 2);
  assert.match(bogus.stderrText(), /unknown option --bogus/);

  const ws = makeTempDir('jjh-literal-h-');
  const literal = captureIo();
  const exit = await main(
    ['run', '--provider', 'mock', '--workspace', ws, '--session-dir', join(ws, 'sessions'), '--', '-h'],
    literal.io,
  );
  assert.equal(exit, 0, literal.stderrText());
  assert.equal(literal.stdoutText().trim(), 'ok');
});

test('sessions list defaults to 20 entries and honors --limit (including 0 for all)', async () => {
  const dir = makeTempDir('jjh-sessions-limit-');
  const baseTime = Date.parse('2026-12-01T00:00:00.000Z');
  for (let i = 0; i < 25; i++) {
    const path = join(dir, `s-${String(i).padStart(2, '0')}.jsonl`);
    const log = SessionLog.create({
      path,
      workspaceRoot: '/ws',
      now: () => new Date(baseTime + i * 60_000),
      redact: (v) => v,
    });
    log.append('user/input', { text: `hi ${i}` });
    log.seal();
  }

  const defJson = captureIo();
  assert.equal(await main(['sessions', 'list', '--session-dir', dir, '--json'], defJson.io), 0);
  const defParsed = JSON.parse(defJson.stdoutText());
  assert.equal(defParsed.total, 25);
  assert.equal(defParsed.limit, 20);
  assert.equal(defParsed.truncated, true);
  assert.equal(defParsed.sessions.length, 20);
  assert.equal(defParsed.sessions[0].file, 's-24.jsonl');

  const defHuman = captureIo();
  assert.equal(await main(['sessions', 'list', '--session-dir', dir], defHuman.io), 0);
  const humanLines = defHuman.stdoutText().trim().split('\n');
  assert.equal(humanLines.length, 21);
  assert.match(humanLines.at(-1), /showing 20 of 25 sessions.*--limit 0/);

  const custom = captureIo();
  assert.equal(await main(['sessions', 'list', '--session-dir', dir, '--limit', '5', '--json'], custom.io), 0);
  const customParsed = JSON.parse(custom.stdoutText());
  assert.equal(customParsed.sessions.length, 5);
  assert.equal(customParsed.truncated, true);

  const all = captureIo();
  assert.equal(await main(['sessions', 'list', '--session-dir', dir, '--limit', '0', '--json'], all.io), 0);
  const allParsed = JSON.parse(all.stdoutText());
  assert.equal(allParsed.sessions.length, 25);
  assert.equal(allParsed.limit, null);
  assert.equal(allParsed.truncated, false);

  for (const bad of ['-1', '1.5', 'nope']) {
    const cap = captureIo();
    assert.equal(await main(['sessions', 'list', '--session-dir', dir, '--limit', bad], cap.io), 2, bad);
    assert.match(cap.stderrText(), /--limit|expected number/);
  }
});

test('--script and --skill-policy missing or invalid JSON files exit 2 (usage error)', async () => {
  const ws = makeTempDir('jjh-bad-json-opt-');
  const badJson = join(ws, 'broken.json');
  writeFileSync(badJson, '{not valid json', 'utf8');

  for (const argv of [
    ['run', 'hi', '--provider', 'mock', '--script', join(ws, 'missing.json'), '--workspace', ws],
    ['run', 'hi', '--provider', 'mock', '--script', badJson, '--workspace', ws],
    ['run', 'hi', '--provider', 'mock', '--skill-policy', join(ws, 'missing.json'), '--risk', 'low', '--workspace', ws],
    ['run', 'hi', '--provider', 'mock', '--skill-policy', badJson, '--risk', 'low', '--workspace', ws],
  ]) {
    const cap = captureIo();
    assert.equal(await main(argv, cap.io), 2, argv.join(' '));
    assert.match(cap.stderrText(), /--script|--skill-policy/);
  }
});

test('smoke honors --config and --headroom-url', async () => {
  const ws = makeTempDir('jjh-smoke-headroom-');
  const cfgPath = join(ws, 'config.json');
  let receivedModel = null;
  let receivedUrl = null;
  const server = createServer((req, res) => {
    receivedUrl = req.url;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      receivedModel = parsed.model;
      const userMsg = parsed.messages.find((m) => m.role === 'user')?.content ?? '';
      const token = userMsg.match(/SMOKE-[a-f0-9-]+/i)?.[0] ?? 'NOPE';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: token }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  writeFileSync(cfgPath, JSON.stringify({ model: 'smoke-cfg-model' }), 'utf8');
  try {
    const cap = captureIo();
    const exit = await main(
      [
        'smoke',
        '--provider', 'openai',
        '--api-key', 'smoke-test-key',
        '--config', cfgPath,
        '--headroom-url', `http://127.0.0.1:${port}`,
        '--workspace', ws,
        '--session-dir', join(ws, 'sessions'),
        '--json',
      ],
      cap.io,
    );
    assert.equal(exit, 0, cap.stderrText() + cap.stdoutText());
    assert.equal(receivedModel, 'smoke-cfg-model');
    assert.match(receivedUrl ?? '', /^\/v1\//);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
