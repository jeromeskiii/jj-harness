// Interactive bare -r/--resume session picker and --allowed-tools/--disallowed-tools enforcement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { makeTempDir } from './tmp-helper.mjs';
import { SessionLog } from '../src/session/log.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { main } from '../src/cli/main.mjs';

function makeTtyStdin(lines) {
  const stream = Readable.from(lines.map((l) => `${l}\n`));
  stream.isTTY = true;
  return stream;
}

function captureIo({ tty = false, stdinLines = [] } = {}) {
  const out = [];
  const err = [];
  return {
    io: {
      stdout: { write: (s) => out.push(s), isTTY: tty },
      stderr: { write: (s) => err.push(s), isTTY: tty },
      stdin: tty ? makeTtyStdin(stdinLines) : { isTTY: false },
    },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

function createSampleSession(sessionDir, { id, workspaceRoot, prompt, createdAt, seal = true }) {
  const path = join(sessionDir, `${id}.jsonl`);
  const log = SessionLog.create({
    path,
    sessionId: id,
    workspaceRoot,
    model: 'mock-model',
    now: () => new Date(createdAt),
    redact: (v) => v,
  });
  log.append('system', { text: 'sys', templateVersion: log.header.promptTemplateVersion });
  log.append('user/input', { text: prompt });
  log.append('llm/stream', {
    assistant: { text: 'done', toolCalls: [] },
    rawStream: [{ type: 'text_delta', text: 'done' }],
  });
  log.append('turn/end', { turn: 1, stopReason: 'completed', steps: 1 });
  if (seal) log.seal();
  return path;
}

test('bare -r/--resume fails closed in non-TTY and runs interactive picker in TTY', async () => {
  const ws = makeTempDir('jjh-picker-ws-');
  const sessionDir = join(ws, 'sessions');
  const sOld = createSampleSession(sessionDir, {
    id: '11111111-aaaa-bbbb-cccc-000000000001',
    workspaceRoot: ws,
    prompt: 'Earlier refactor task',
    createdAt: '2026-12-30T10:00:00.000Z',
    seal: true,
  });
  const sNew = createSampleSession(sessionDir, {
    id: '22222222-aaaa-bbbb-cccc-000000000002',
    workspaceRoot: ws,
    prompt: 'Newest bug fix task',
    createdAt: '2026-12-31T10:00:00.000Z',
    seal: false,
  });

  // Non-TTY fails closed with exit 2.
  const nonTty = captureIo({ tty: false });
  assert.equal(
    await main(
      ['-r', '-p', 'next', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session-dir', sessionDir],
      nonTty.io,
    ),
    2,
  );
  assert.match(nonTty.stderr(), /interactive terminal/);

  // TTY: picking "2" selects the older sealed session and auto-forks it without mutating the parent.
  const parentBefore = readFileSync(sOld, 'utf8');
  const pick2 = captureIo({ tty: true, stdinLines: ['2'] });
  const exit2 = await main(
    [
      '-r',
      '-p',
      'continue older',
      '--provider',
      'mock',
      '--config',
      'none',
      '--workspace',
      ws,
      '--session-dir',
      sessionDir,
      '--output-format',
      'json',
    ],
    pick2.io,
  );
  assert.equal(exit2, 0, pick2.stderr());
  assert.match(pick2.stderr(), /Newest bug fix task/);
  assert.match(pick2.stderr(), /Earlier refactor task/);
  const final2 = JSON.parse(pick2.stdout().trim());
  assert.equal(final2.ok, true);
  assert.equal(final2.validationOk, true);
  assert.equal(final2.parentSessionId, '11111111-aaaa-bbbb-cccc-000000000001');
  assert.notEqual(final2.sessionPath, sOld);
  assert.equal(readFileSync(sOld, 'utf8'), parentBefore, 'sealed parent log stays byte-identical');

  // TTY: pressing Enter picks default #1 (now the newest open or just-created sealed session).
  // Re-test against a fresh session dir where #1 is unsealed so Enter resumes in place.
  const openDir = join(ws, 'sessions-open');
  const openPath = createSampleSession(openDir, {
    id: '33333333-aaaa-bbbb-cccc-000000000003',
    workspaceRoot: ws,
    prompt: 'Open session prompt',
    createdAt: '2026-12-31T12:00:00.000Z',
    seal: false,
  });
  const pickDefault = captureIo({ tty: true, stdinLines: [''] });
  const exitDef = await main(
    [
      '--resume',
      '-p',
      'resume open',
      '--provider',
      'mock',
      '--config',
      'none',
      '--workspace',
      ws,
      '--session-dir',
      openDir,
      '--output-format',
      'json',
    ],
    pickDefault.io,
  );
  assert.equal(exitDef, 0, pickDefault.stderr());
  const finalDef = JSON.parse(pickDefault.stdout().trim());
  assert.equal(finalDef.sessionPath, openPath, 'default Enter resumes open session #1 in place');
  assert.equal(finalDef.validationOk, true);

  // TTY: typing 'q' cancels with exit 130.
  const cancel = captureIo({ tty: true, stdinLines: ['q'] });
  assert.equal(
    await main(
      ['-r', '-p', 'cancel me', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session-dir', sessionDir],
      cancel.io,
    ),
    130,
  );
  assert.match(cancel.stderr(), /cancelled/i);

  // TTY: invalid number exits 2.
  const invalid = captureIo({ tty: true, stdinLines: ['99'] });
  assert.equal(
    await main(
      ['-r', '-p', 'bad pick', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session-dir', sessionDir],
      invalid.io,
    ),
    2,
  );
  assert.match(invalid.stderr(), /invalid selection/);

  // TTY: empty workspace fails closed with exit 2.
  const emptyWs = makeTempDir('jjh-picker-empty-');
  const emptyCap = captureIo({ tty: true, stdinLines: ['1'] });
  assert.equal(
    await main(
      ['-r', '-p', 'none', '--provider', 'mock', '--config', 'none', '--workspace', emptyWs, '--session-dir', sessionDir],
      emptyCap.io,
    ),
    2,
  );
  assert.match(emptyCap.stderr(), /no sessions found/);
  assert.ok(existsSync(sNew));
});

test('--allowed-tools and --disallowed-tools restrict registry, schemas, and tool execution', async () => {
  const ws = makeTempDir('jjh-tool-filter-');
  const sessionDir = join(ws, 'sessions');

  // Unit-level runtime verification: allowedTools limits registry; disallowedTools overrides allowedTools.
  const rtAllowed = createRuntime({
    provider: 'mock',
    workspaceRoot: ws,
    sessionDir,
    configPath: 'none',
    allowedTools: ['fs_read', 'jj_status', 'fs_write'],
    disallowedTools: ['fs_write'],
  });
  assert.deepEqual(rtAllowed.tools.names(), ['fs_read', 'jj_status']);
  assert.deepEqual(
    rtAllowed.tools.definitions().map((d) => d.name),
    ['fs_read', 'jj_status'],
    'disallowed tools are absent from model tool schemas',
  );

  // End-to-end CLI: model tries to call disallowed fs_write -> TOOL_NOT_FOUND, file is never created.
  const scriptPath = join(ws, 'script.json');
  writeFileSync(
    scriptPath,
    JSON.stringify([
      {
        kind: 'stream',
        toolCalls: [
          { id: 'c1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'blocked.txt', content: 'nope' }) },
        ],
      },
      { kind: 'stream', text: 'could not write' },
    ]),
  );
  const runCap = captureIo();
  const exit = await main(
    [
      '-p',
      'try to write',
      '--provider',
      'mock',
      '--config',
      'none',
      '--script',
      scriptPath,
      '--workspace',
      ws,
      '--session-dir',
      sessionDir,
      '--yes',
      '--allowed-tools',
      'fs_read',
      '--allowed-tools',
      'jj_status',
      '--disallowed-tools',
      'fs_write,process_exec',
      '--json',
    ],
    runCap.io,
  );
  assert.equal(exit, 0, runCap.stderr());
  assert.equal(existsSync(join(ws, 'blocked.txt')), false, 'disallowed fs_write must never write');
  const records = runCap
    .stdout()
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const toolResult = records.find((r) => r.type === 'tool/result');
  assert.ok(toolResult, 'tool/result recorded');
  assert.equal(toolResult.data.isError, true);
  assert.match(toolResult.data.content, /TOOL_NOT_FOUND|unknown tool/);
  const finalRec = records.find((r) => r.type === 'final');
  assert.equal(finalRec.validationOk, true);
});

test('--allowed-tools and --disallowed-tools fail closed on unknown, empty, conflicting, or out-of-scope use', async () => {
  const ws = makeTempDir('jjh-tool-filter-err-');
  const sessionDir = join(ws, 'no-sessions');

  const cases = [
    [
      ['-p', 'hi', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session-dir', sessionDir, '--allowed-tools', 'not_a_tool'],
      /unknown tool "not_a_tool" in --allowed-tools/,
    ],
    [
      ['-p', 'hi', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session-dir', sessionDir, '--disallowed-tools', 'nope'],
      /unknown tool "nope" in --disallowed-tools/,
    ],
    [
      ['-p', 'hi', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session-dir', sessionDir, '--allowed-tools='],
      /--allowed-tools requires a non-empty value/,
    ],
    [
      ['-p', 'hi', '--provider', 'mock', '--config', 'none', '--workspace', ws, '--session-dir', sessionDir, '--allowed-tools', 'fs_read,'],
      /comma-separated tool names/,
    ],
    [
      [
        '-p',
        'hi',
        '--provider',
        'mock',
        '--config',
        'none',
        '--workspace',
        ws,
        '--session-dir',
        sessionDir,
        '--require-tool',
        'fs_write',
        '--disallowed-tools',
        'fs_write',
      ],
      /--require-tool fs_write cannot be satisfied/,
    ],
    [
      ['tools', '--allowed-tools', 'fs_read'],
      /--allowed-tools is not valid for "tools"/,
    ],
  ];

  for (const [argv, pattern] of cases) {
    const cap = captureIo();
    const exit = await main(argv, cap.io);
    assert.equal(exit, 2, argv.join(' '));
    assert.match(cap.stderr() + cap.stdout(), pattern, argv.join(' '));
  }
  assert.equal(existsSync(sessionDir), false, 'rejected invocations create no session files');

  const helpCap = captureIo();
  assert.equal(await main(['-h'], helpCap.io), 0);
  assert.match(helpCap.stdout(), /--allowed-tools/);
  assert.match(helpCap.stdout(), /--disallowed-tools/);
  assert.match(helpCap.stdout(), /-r, --resume \[id\|file\]/);
});
