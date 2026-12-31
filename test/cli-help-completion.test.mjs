// PR 2 CLI ergonomics: grouped help, per-command help, scoped flag validation,
// shell completions (zsh/bash/fish), and fast-path lazy imports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli/main.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli/main.mjs', import.meta.url));

function captureIo() {
  const out = [];
  const err = [];
  return {
    io: {
      stdout: { write: (s) => out.push(s) },
      stderr: { write: (s) => err.push(s) },
      stdin: { isTTY: false },
    },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

test('per-subcommand help renders only options valid for that command', async () => {
  const sessionsCap = captureIo();
  assert.equal(await main(['sessions', '-h'], sessionsCap.io), 0);
  const sessionsHelp = sessionsCap.stdout();
  assert.match(sessionsHelp, /^jjh sessions —/m);
  assert.match(sessionsHelp, /--limit <n>/);
  assert.match(sessionsHelp, /--older-than <days>/);
  assert.match(sessionsHelp, /--apply/);
  assert.doesNotMatch(sessionsHelp, /--docker-image/);
  assert.doesNotMatch(sessionsHelp, /--online/);

  const toolsCap = captureIo();
  assert.equal(await main(['tools', '-h'], toolsCap.io), 0);
  const toolsHelp = toolsCap.stdout();
  assert.match(toolsHelp, /^jjh tools —/m);
  assert.match(toolsHelp, /--json/);
  assert.doesNotMatch(toolsHelp, /--provider/);
  assert.doesNotMatch(toolsHelp, /--yes/);

  const helpCmd = captureIo();
  assert.equal(await main(['help', 'doctor'], helpCmd.io), 0);
  assert.match(helpCmd.stdout(), /^jjh doctor —/m);
  assert.match(helpCmd.stdout(), /--online/);
  assert.doesNotMatch(helpCmd.stdout(), /--max-steps/);

  const unknownHelp = captureIo();
  assert.equal(await main(['help', 'bogus'], unknownHelp.io), 2);
  assert.match(unknownHelp.stderr(), /unknown command: bogus/);

  const unknownFlagHelp = captureIo();
  assert.equal(await main(['bogus', '-h'], unknownFlagHelp.io), 2);
  assert.match(unknownFlagHelp.stderr(), /unknown command: bogus/);
});

test('command-scoped flag validation rejects irrelevant flags fail-closed (exit 2)', async () => {
  const badCases = [
    [['tools', '--docker-image', 'alpine'], /--docker-image is not valid for "tools"/],
    [['tools', '--yes'], /--yes is not valid for "tools"/],
    [['doctor', '--max-steps', '5'], /--max-steps is not valid for "doctor"/],
    [['sessions', 'list', '--online'], /--online is not valid for "sessions"/],
    [['validate', 'foo.jsonl', '--apply'], /--apply is not valid for "validate"/],
    [['completion', 'zsh', '--json'], /--json is not valid for \\?"completion\\?"/],
    [['config', 'list', '--provider', 'venice'], /--provider is not valid for "config"/],
    [['--all'], /--all can only be used with -h\/--help/],
  ];

  for (const [argv, pattern] of badCases) {
    const cap = captureIo();
    const exit = await main(argv, cap.io);
    assert.equal(exit, 2, `${argv.join(' ')} should exit 2`);
    assert.match(cap.stderr() + cap.stdout(), pattern, argv.join(' '));
  }
});

test('jjh completion generates zsh, bash, and fish scripts and fails closed on invalid shells', async () => {
  const zshCap = captureIo();
  assert.equal(await main(['completion', 'zsh'], zshCap.io), 0);
  const zsh = zshCap.stdout();
  assert.match(zsh, /^#compdef jjh/m);
  assert.match(zsh, /_jjh\(\)/);
  assert.match(zsh, /compdef _jjh jjh/);
  assert.match(zsh, /'completion:/);
  assert.match(zsh, /\(mock replay openai anthropic venice\)/);
  // Zsh only suggests files/dirs for actual path options, not --model or --limit.
  assert.match(zsh, /--workspace\[[^\]]+\]:<dir>:_files -\//);
  assert.match(zsh, /--fixture\[[^\]]+\]:<file>:_files/);
  assert.doesNotMatch(zsh, /--model\[[^\]]+\]:<id>:_files/);
  assert.doesNotMatch(zsh, /--limit\[[^\]]+\]:<n>:_files/);
  assert.doesNotMatch(zsh, /--max-steps\[[^\]]+\]:<n>:_files/);

  const bashCap = captureIo();
  assert.equal(await main(['completion', 'bash'], bashCap.io), 0);
  const bash = bashCap.stdout();
  assert.match(bash, /_jjh_completions\(\)/);
  assert.match(bash, /complete -F _jjh_completions jjh/);
  assert.match(bash, /--permission-mode/);
  assert.match(bash, /default acceptEdits plan bypass/);

  // Validate generated bash script syntax when bash is available.
  const bashCheck = spawnSync('bash', ['-n'], { input: bash, encoding: 'utf8' });
  if (!bashCheck.error) {
    assert.equal(bashCheck.status, 0, `bash -n failed: ${bashCheck.stderr}`);
  }

  const fishCap = captureIo();
  assert.equal(await main(['completion', 'fish'], fishCap.io), 0);
  const fish = fishCap.stdout();
  assert.match(fish, /complete -c jjh -f/);
  assert.match(fish, /-a 'sessions'/);
  assert.match(fish, /-l permission-mode -r -a 'default acceptEdits plan bypass'/);

  for (const argv of [['completion'], ['completion', 'powershell']]) {
    const bad = captureIo();
    assert.equal(await main(argv, bad.io), 2, argv.join(' '));
    assert.match(bad.stderr(), /zsh \| bash \| fish/);
  }
});

test('fast-path bootstrap: src/cli/main.mjs lazily imports runtime, TUI, tools, and session modules', () => {
  const src = readFileSync(CLI_PATH, 'utf8');
  const staticImports = [...src.matchAll(/^import\s+[\s\S]*?from\s+['"]([^'"]+)['"];/gm)].map((m) => m[1]);
  for (const heavy of [
    '../runtime/wire.mjs',
    './tui.mjs',
    '../session/log.mjs',
    '../session/derive.mjs',
    '../session/inventory.mjs',
    '../llm/fixture.mjs',
    '../tools/builtin.mjs',
  ]) {
    assert.equal(staticImports.includes(heavy), false, `${heavy} must be dynamically imported, not eager`);
  }

  // Real subprocess smoke check for fast-path commands.
  for (const args of [['-v'], ['-h'], ['completion', 'zsh']]) {
    const res = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8' });
    assert.equal(res.status, 0, `${args.join(' ')} failed: ${res.stderr}`);
    assert.ok(res.stdout.trim().length > 0, `${args.join(' ')} produced output`);
  }
});
