// Custom `.jjh/commands/*.md` slash commands and config-driven lifecycle hooks (`pre-tool`, `post-tool`, `on-stop`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeTempDir } from './tmp-helper.mjs';
import { Config } from '../src/runtime/config.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { expandCustomCommand, loadCustomCommands, resolveCustomCommand } from '../src/runtime/commands.mjs';
import { matchGlob, validateUserHooks } from '../src/runtime/user-hooks.mjs';
import { checkCommands, checkHooks } from '../src/runtime/doctor.mjs';
import { main as runCli } from '../src/cli/main.mjs';
import { createView, ingestEvent, runTui } from '../src/cli/tui.mjs';

class FakeInput extends EventEmitter {
  constructor() {
    super();
    this.isTTY = true;
  }
  setRawMode() {}
  resume() {}
  pause() {}
  setEncoding() {}
  send(s) { this.emit('data', s); }
}

class FakeOutput extends EventEmitter {
  constructor(columns = 100, rows = 30) {
    super();
    this.isTTY = true;
    this.columns = columns;
    this.rows = rows;
    this.frames = [];
  }
  write(chunk) { this.frames.push(String(chunk)); return true; }
  text() { return this.frames.join(''); }
}

const emptyStdin = () => {
  const s = new PassThrough();
  s.end();
  return s;
};
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await tick(15);
  }
  throw new Error('waitFor timed out');
}

// ---------- 1. Custom .jjh/commands/*.md discovery, confinement & expansion ----------

test('loadCustomCommands merges global + project (project wins), supports namespaces, blocks escapes & reserved names', () => {
  const base = makeTempDir('jjh-cmds-');
  const ws = join(base, 'ws');
  const globalDir = join(base, 'global-cmds');
  const outsideFile = join(base, 'secret.md');
  mkdirSync(join(ws, '.jjh', 'commands', 'pr'), { recursive: true });
  mkdirSync(globalDir, { recursive: true });

  writeFileSync(outsideFile, '---\ndescription: escaped\n---\nDO NOT LOAD\n');
  writeFileSync(join(globalDir, 'review.md'), '---\ndescription: global review\n---\nGlobal review: $ARGUMENTS\n');
  writeFileSync(join(globalDir, 'global-only.md'), '# Global helper\nRun checks on $1.\n');

  // Project overrides global `review.md`
  writeFileSync(
    join(ws, '.jjh', 'commands', 'review.md'),
    '---\ndescription: project review\nargument-hint: <target>\n---\nReview $1 carefully ($ARGUMENTS).\n',
  );
  // Namespaced 1-level command: /pr:audit
  writeFileSync(join(ws, '.jjh', 'commands', 'pr', 'audit.md'), 'Audit the PR diff for security issues.\n');
  // Reserved built-in names must be ignored
  writeFileSync(join(ws, '.jjh', 'commands', 'exit.md'), 'Shadow exit\n');
  writeFileSync(join(ws, '.jjh', 'commands', 'land.md'), 'Shadow land\n');
  // Hidden dotfile ignored
  writeFileSync(join(ws, '.jjh', 'commands', '.hidden.md'), 'Hidden\n');
  // Symlink escape ignored
  symlinkSync(outsideFile, join(ws, '.jjh', 'commands', 'escape.md'));

  try {
    const cmds = loadCustomCommands({ workspaceRoot: ws, userCommandsDir: globalDir });
    assert.deepEqual(cmds.map((c) => c.name), ['/global-only', '/pr:audit', '/review']);

    const review = cmds.find((c) => c.id === 'review');
    assert.equal(review.source, 'project');
    assert.equal(review.description, 'project review');
    assert.equal(review.argumentHint, '<target>');

    assert.equal(
      expandCustomCommand(review, 'src/app.mjs "edge case"'),
      'Review src/app.mjs carefully (src/app.mjs "edge case").',
    );

    const audit = cmds.find((c) => c.id === 'pr:audit');
    assert.equal(
      expandCustomCommand(audit, 'focus on auth'),
      'Audit the PR diff for security issues.\n\nUser arguments:\nfocus on auth',
    );

    const resolved = resolveCustomCommand('/pr:audit check tokens', cmds);
    assert.equal(resolved.command.name, '/pr:audit');
    assert.match(resolved.prompt, /check tokens/);
    assert.equal(resolveCustomCommand('/nonexistent', cmds), null);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('custom commands work in headless -p, jjh chat, and jjh tui (palette + execution)', async () => {
  const base = makeTempDir('jjh-cmds-e2e-');
  const ws = join(base, 'ws');
  const sessionDir = join(base, 'sessions');
  mkdirSync(join(ws, '.jjh', 'commands'), { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(ws, '.jjh', 'commands', 'check.md'),
    '---\ndescription: run targeted check\nargument-hint: <area>\n---\nPlease inspect area $1 thoroughly.\n',
  );
  const scriptPath = join(base, 'script.json');
  writeFileSync(scriptPath, JSON.stringify([{ kind: 'stream', text: 'inspected ok' }]));

  try {
    // 1. Headless `jjh -p "/check auth"`
    {
      const out = [];
      const err = [];
      const code = await runCli(
        ['-p', '/check auth', '--provider', 'mock', '--script', scriptPath, '--workspace', ws, '--session-dir', sessionDir, '--config', 'none', '--output-format', 'stream-json'],
        { stdin: emptyStdin(), stdout: { write: (s) => out.push(String(s)) }, stderr: { write: (s) => err.push(String(s)) } },
      );
      assert.equal(code, 0);
      const events = out.join('').trim().split('\n').map((l) => JSON.parse(l));
      const userEv = events.find((e) => e.type === 'user/input');
      assert.equal(userEv.data.text, 'Please inspect area auth thoroughly.');
      const finalEv = events.find((e) => e.type === 'final');
      assert.equal(finalEv.validationOk, true);
    }

    // 2. `jjh chat` lists `/commands` and expands `/check billing`
    {
      const stdin = new PassThrough();
      stdin.end('/commands\n/check billing\n/exit\n');
      const out = [];
      const err = [];
      const code = await runCli(
        ['chat', '--provider', 'mock', '--script', scriptPath, '--workspace', ws, '--session-dir', sessionDir, '--config', 'none', '--json'],
        { stdin, stdout: { write: (s) => out.push(String(s)) }, stderr: { write: (s) => err.push(String(s)) } },
      );
      assert.equal(code, 0);
      const events = out.join('').trim().split('\n').map((l) => JSON.parse(l));
      const cmdsEv = events.find((e) => e.type === 'commands');
      assert.ok(cmdsEv.commands.some((c) => c.name === '/check' && c.source === 'project'));
      const userEv = events.find((e) => e.type === 'user/input');
      assert.equal(userEv.data.text, 'Please inspect area billing thoroughly.');
    }

    // 3. `jjh tui` shows `/check` in `/` completion palette, `/commands` lists it, and `/check ui` expands & runs
    {
      const stdin = new FakeInput();
      const stdout = new FakeOutput(110, 30);
      const sessionPath = join(sessionDir, 'tui-cmd.jsonl');
      const tuiPromise = runTui({
        options: {
          workspaceRoot: ws,
          sessionPath,
          provider: 'mock',
          script: [{ kind: 'stream', text: 'ui checked' }],
          configPath: 'none',
        },
        opts: {},
        io: { stdin, stdout },
      });

      await tick(25);
      // Typing `/ch` opens autocomplete showing custom command `/check [project]`
      stdin.send('/ch');
      await waitFor(() => stdout.text().includes('/check') && stdout.text().includes('[project]'));
      // Tab accepts `/check `, then add arg and submit
      stdin.send('\tui\r');
      await waitFor(() => stdout.text().includes('ui checked'));
      stdin.send('/commands\r');
      await waitFor(() => stdout.text().includes('1 custom command'));
      stdin.send('/exit\r');
      assert.equal(await tuiPromise, 0);

      const entries = readFileSync(sessionPath, 'utf8').trim().split('\n').map(JSON.parse);
      const userEv = entries.find((e) => e.type === 'user/input');
      assert.equal(userEv.data.text, 'Please inspect area ui thoroughly.');
      assert.equal(validateReplay(entries).ok, true);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------- 2. Lifecycle hooks validation, confinement, redaction, and execution ----------

test('validateUserHooks enforces argv-only schema and matchGlob matches tool/path patterns', () => {
  const valid = validateUserHooks({
    preTool: [{ name: 'guard', tools: ['fs_write', 'fs_edit'], paths: ['migrations/**'], argv: ['node', 'check.mjs'] }],
    'post-tool': [{ argv: ['node', 'fmt.mjs', '{path}'], injectOutput: true }],
    onStop: [{ argv: ['node', 'notify.mjs'], blocking: false }],
  });
  assert.equal(valid['pre-tool'][0].blocking, true);
  assert.equal(valid['post-tool'][0].blocking, false);
  assert.equal(valid['post-tool'][0].injectOutput, true);
  assert.equal(valid['on-stop'][0].name, 'on-stop-1');

  assert.throws(() => validateUserHooks({ unknown: [] }), /unknown hook event/);
  assert.throws(() => validateUserHooks({ 'pre-tool': [{ argv: 'echo hi' }] }), /non-empty array of strings/);
  assert.throws(() => validateUserHooks({ 'pre-tool': [{ argv: [] }] }), /non-empty array of strings/);
  assert.throws(() => validateUserHooks({ 'pre-tool': [{ argv: ['node', '-v'], timeoutMs: 999999 }] }), /timeoutMs/);

  assert.equal(matchGlob('src/**/*.mjs', 'src/tools/jj.mjs'), true);
  assert.equal(matchGlob('src/**/*.mjs', 'src/app.mjs'), true);
  assert.equal(matchGlob('migrations/**', 'migrations/001.sql'), true);
  assert.equal(matchGlob('migrations/**', 'src/001.sql'), false);
  assert.equal(matchGlob('jj_*', 'jj_bookmark'), true);
  assert.equal(matchGlob('jj_*', 'fs_write'), false);
});

test('pre-tool blocks matching edits, post-tool formats & injects output, on-stop gates & notifies, secrets stay isolated', async () => {
  const base = makeTempDir('jjh-hooks-');
  const ws = join(base, 'ws');
  const sessionDir = join(base, 'sessions');
  const scriptsDir = join(ws, 'scripts');
  mkdirSync(join(ws, '.jjh'), { recursive: true });
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });

  // pre-tool script: blocks anything in migrations/ and prints a secret-looking token to verify redaction
  writeFileSync(
    join(scriptsDir, 'guard.mjs'),
    `if (process.env.OPENAI_API_KEY || process.env.VENICE_API_KEY || process.env.JJH_API_KEY) {
       console.error('LEAKED_API_KEY');
       process.exit(2);
     }
     console.error('blocked migration edit sk-secret1234567890');
     process.exit(1);\n`,
  );

  // post-tool formatter: uppercases written file & outputs summary (checks no LLM key leaked)
  writeFileSync(
    join(scriptsDir, 'fmt.mjs'),
    `import { readFileSync, writeFileSync } from 'node:fs';
     if (process.env.VENICE_API_KEY || process.env.JJH_API_KEY) process.exit(9);
     const p = process.argv[2];
     writeFileSync(p, readFileSync(p, 'utf8').toUpperCase());
     console.log('formatted ' + p + ' event=' + process.env.JJH_HOOK_EVENT);\n`,
  );

  // on-stop script: blocks on first call (creates marker), passes on second call
  const marker = join(ws, '.on-stop-once');
  writeFileSync(
    join(scriptsDir, 'on-stop.mjs'),
    `import { existsSync, writeFileSync } from 'node:fs';
     if (!existsSync(${JSON.stringify(marker)})) {
       writeFileSync(${JSON.stringify(marker)}, 'seen\\n');
       console.error('add final summary note first');
       process.exit(1);
     }
     writeFileSync(${JSON.stringify(join(ws, '.on-stop-passed'))}, process.env.JJH_HOOK_STOP_REASON || '');
     console.log('stop ok');\n`,
  );

  writeFileSync(
    join(ws, '.jjh', 'hooks.json'),
    JSON.stringify({
      'pre-tool': [
        {
          name: 'guard-migrations',
          tools: ['fs_write', 'fs_edit'],
          paths: ['migrations/**'],
          argv: [process.execPath, 'scripts/guard.mjs'],
          blocking: true,
        },
      ],
      'post-tool': [
        {
          name: 'fmt-txt',
          tools: ['fs_write'],
          paths: ['src/**'],
          argv: [process.execPath, 'scripts/fmt.mjs', '{path}'],
          injectOutput: true,
        },
      ],
      'on-stop': [
        {
          name: 'stop-gate',
          argv: [process.execPath, 'scripts/on-stop.mjs'],
          blocking: true,
        },
      ],
    }),
  );

  try {
    const rt = createRuntime({
      workspaceRoot: ws,
      sessionPath: join(sessionDir, 'hooks.jsonl'),
      trustProject: true,
      provider: 'mock',
      configPath: 'none',
      env: { ...process.env, VENICE_API_KEY: 'VENICE_INFERENCE_KEY_supersecret12345', JJH_API_KEY: 'sk-topsecret123456' },
      approvalPrompt: async () => 'allow_tool',
      script: [
        // Step 1: blocked by pre-tool hook
        { kind: 'stream', toolCalls: [{ id: 'w1', name: 'fs_write', argsRaw: JSON.stringify({ path: 'migrations/001.sql', content: 'DROP TABLE;' }) }] },
        // Step 2: allowed; post-tool hook formats src/hello.txt to uppercase & injects output
        { kind: 'stream', toolCalls: [{ id: 'w2', name: 'fs_write', argsRaw: JSON.stringify({ path: 'src/hello.txt', content: 'hello world\n' }) }] },
        // Step 3: tries to finish -> blocked once by on-stop hook -> continues to Step 4
        { kind: 'stream', text: 'first attempt done' },
        // Step 4: finishes -> on-stop passes
        { kind: 'stream', text: 'final summary complete' },
      ],
    });

    const res = await rt.run({ text: 'edit files and finish' });
    assert.equal(res.ok, true);
    assert.equal(res.text, 'final summary complete');

    // 1. Pre-tool blocked migrations/001.sql cleanly and redacted secret in hook output
    assert.equal(existsSync(join(ws, 'migrations/001.sql')), false, 'blocked write must not create file');
    const results = rt.session.find('tool/result').map((e) => e.data);
    assert.equal(results[0].denied, true);
    assert.match(results[0].content, /HOOK_BLOCKED/);
    assert.doesNotMatch(results[0].content, /sk-secret1234567890/);
    assert.match(results[0].content, /\[REDACTED:sk-key\]/);

    // 2. Post-tool formatted src/hello.txt and injected feedback into context/delta
    assert.equal(readFileSync(join(ws, 'src/hello.txt'), 'utf8'), 'HELLO WORLD\n');
    const deltas = rt.session.find('context/delta').map((e) => e.data.text);
    assert.ok(deltas.some((d) => d.includes('formatted src/hello.txt event=post-tool')));

    // 3. On-stop blocked once, then passed on continuation
    const hookRuns = rt.session.find('hook/run').map((e) => e.data);
    assert.deepEqual(
      hookRuns.map((h) => [h.event, h.name, h.ok, h.blocked]),
      [
        ['pre-tool', 'guard-migrations', false, true],
        ['post-tool', 'fmt-txt', true, false],
        ['on-stop', 'stop-gate', false, true],
        ['on-stop', 'stop-gate', true, false],
      ],
    );
    assert.equal(readFileSync(join(ws, '.on-stop-passed'), 'utf8'), 'completed');
    assert.equal(validateReplay(rt.session.entries()).ok, true);

    // 4. TUI reducer renders hook/run events cleanly
    const view = createView();
    for (const ev of rt.session.find('hook/run')) ingestEvent(view, ev);
    assert.ok(view.blocks.some((b) => b.role === 'error' && b.text.includes('guard-migrations') && b.text.includes('blocked')));
    assert.ok(view.blocks.some((b) => b.role === 'info' && b.text.includes('fmt-txt') && b.text.includes('ok')));

    // 5. --no-hooks / hooksEnabled=false disables all hooks
    const cfgOff = Config.load({ workspaceRoot: ws, configPath: 'none', hooksEnabled: false });
    assert.equal(checkHooks(cfgOff).status, 'skip');
    assert.match(checkHooks(cfgOff).detail, /disabled/);

    // 6. doctor reports enabled hooks and commands
    const cfgOn = Config.load({ workspaceRoot: ws, configPath: 'none', trustProject: true });
    const hCheck = checkHooks(cfgOn);
    assert.equal(hCheck.status, 'ok');
    assert.match(hCheck.detail, /pre-tool=1.*post-tool=1.*on-stop=1/);
    assert.equal(checkCommands(cfgOn).status, 'skip');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('jjh config set hooks persists validated hooks and --no-hooks skips execution in CLI run', async () => {
  const base = makeTempDir('jjh-hooks-cli-');
  const ws = join(base, 'ws');
  const sessionDir = join(base, 'sessions');
  const configPath = join(base, 'config.json');
  const marker = join(base, 'ran.txt');
  mkdirSync(ws, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });

  const hookJson = JSON.stringify({
    'on-stop': [{ name: 'touch-marker', argv: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`] }],
  });
  const scriptPath = join(base, 'script.json');
  writeFileSync(scriptPath, JSON.stringify([{ kind: 'stream', text: 'done' }]));

  try {
    // Save via `jjh config set hooks`
    const setCode = await runCli(['config', 'set', 'hooks', hookJson, '--config', configPath], {
      stdin: emptyStdin(),
      stdout: { write() {} },
      stderr: { write() {} },
    });
    assert.equal(setCode, 0);

    // Run with --no-hooks: marker must NOT be written
    const noHooksCode = await runCli(
      ['-p', 'hi', '--provider', 'mock', '--script', scriptPath, '--workspace', ws, '--session-dir', sessionDir, '--config', configPath, '--no-hooks'],
      { stdin: emptyStdin(), stdout: { write() {} }, stderr: { write() {} } },
    );
    assert.equal(noHooksCode, 0);
    assert.equal(existsSync(marker), false, '--no-hooks must suppress configured hooks');

    // Run normally: on-stop hook fires and creates marker
    const normalCode = await runCli(
      ['-p', 'hi', '--provider', 'mock', '--script', scriptPath, '--workspace', ws, '--session-dir', sessionDir, '--config', configPath],
      { stdin: emptyStdin(), stdout: { write() {} }, stderr: { write() {} } },
    );
    assert.equal(normalCode, 0);
    assert.equal(readFileSync(marker, 'utf8'), 'yes');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
