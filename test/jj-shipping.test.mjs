// Jujutsu shipping tools (jj_bookmark, jj_squash, jj_rebase, jj_git_push),
// remote-push approval safety, approval previews, and `/land` in TUI & chat.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeTempDir } from './tmp-helper.mjs';
import { createRuntime } from '../src/runtime/wire.mjs';
import { validateReplay } from '../src/session/derive.mjs';
import { approvalPreview } from '../src/cli/approval-preview.mjs';
import { parseLandArgs } from '../src/cli/land.mjs';
import { main as runCli } from '../src/cli/main.mjs';
import { SLASH_COMMANDS, approvalChoice, describeApproval, runTui } from '../src/cli/tui.mjs';
import {
  bookmarkArgv,
  classifyPushError,
  gitPushArgv,
  rebaseArgv,
  rejectDangerousRebaseRevset,
  squashArgv,
  validateBookmarkArgs,
  validateBookmarkName,
  validateFilesetPath,
  validateGitPushArgs,
  validateRebaseArgs,
  validateRemoteName,
  validateSquashArgs,
} from '../src/tools/jj.mjs';

const JJ_BIN = process.env.JJH_JJ_BIN || 'jj';
const HAS_JJ = spawnSync(JJ_BIN, ['--version']).status === 0;
const HAS_GIT = spawnSync('git', ['--version']).status === 0;

function initRepoWithRemote() {
  const base = makeTempDir('jjh-ship-');
  const remote = join(base, 'remote.git');
  const repo = join(base, 'repo');
  const sessionDir = join(base, 'sessions');
  mkdirSync(remote, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });

  const git = (args, cwd = remote) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  const jj = (args, cwd = repo) =>
    spawnSync(JJ_BIN, ['--no-pager', '--color=never', ...args], { cwd, encoding: 'utf8' });

  assert.equal(git(['init', '--bare', remote]).status, 0);
  assert.equal(jj(['git', 'init']).status, 0);
  assert.equal(jj(['config', 'set', '--repo', 'user.name', 'Test']).status, 0);
  assert.equal(jj(['config', 'set', '--repo', 'user.email', 't@e.com']).status, 0);
  assert.equal(git(['config', 'user.name', 'Test'], repo).status, 0);
  assert.equal(git(['config', 'user.email', 't@e.com'], repo).status, 0);
  assert.equal(jj(['git', 'remote', 'add', 'origin', remote]).status, 0);

  const cleanup = () => rmSync(base, { recursive: true, force: true });
  return { base, remote, repo, sessionDir, git, jj, cleanup };
}

class FakeInput extends EventEmitter {
  constructor() {
    super();
    this.isTTY = true;
    this.raw = false;
  }
  setRawMode(v) { this.raw = Boolean(v); }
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

const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await tick(15);
  }
  throw new Error('waitFor timed out');
}

// ---------- 1. Pure validation, argv builders, push error classifier, /land arg parser ----------

test('shipping validators reject unsafe bookmark/remote/fileset/revset inputs and build exact argvs', () => {
  assert.equal(validateBookmarkName('feat/jj-shipping'), null);
  assert.ok(validateBookmarkName('--all'));
  assert.ok(validateBookmarkName('bad name'));
  assert.ok(validateBookmarkName('a..b'));
  assert.ok(validateBookmarkName('foo.lock'));
  assert.ok(validateBookmarkName('/leading'));
  assert.ok(validateBookmarkName('trailing/'));
  assert.ok(validateBookmarkName('a@{0}'));

  assert.equal(validateRemoteName('origin'), null);
  assert.ok(validateRemoteName('-origin'));
  assert.ok(validateRemoteName('bad remote'));

  assert.equal(validateFilesetPath('src/tools/jj.mjs'), null);
  assert.ok(validateFilesetPath('../escape.txt'));
  assert.ok(validateFilesetPath('/etc/passwd'));
  assert.ok(validateFilesetPath('-r'));

  // Dangerous rebase revsets
  assert.ok(rejectDangerousRebaseRevset('all()', 'source'));
  assert.ok(rejectDangerousRebaseRevset('root()', 'source'));
  assert.ok(rejectDangerousRebaseRevset('immutable()', 'branch'));
  assert.ok(rejectDangerousRebaseRevset('immutable_heads()', 'destination'));
  assert.ok(rejectDangerousRebaseRevset('visible_heads()', 'revisions'));
  assert.ok(rejectDangerousRebaseRevset('..', 'source'));
  assert.ok(rejectDangerousRebaseRevset('::', 'destination'));
  assert.equal(rejectDangerousRebaseRevset('@-', 'source'), null);
  assert.equal(rejectDangerousRebaseRevset('trunk()', 'destination'), null);

  // Composite arg validators
  assert.ok(validateBookmarkArgs({ action: 'delete', name: 'feat', revset: '@' }).length > 0);
  assert.equal(validateBookmarkArgs({ action: 'set', name: 'feat', revset: '@-' }).length, 0);
  assert.ok(validateSquashArgs({ message: 'x', useDestinationMessage: true }).length > 0);
  assert.ok(validateRebaseArgs({ destination: 'main', source: '@', branch: '@' }).length > 0);
  assert.ok(validateGitPushArgs({ remote: '--bad', bookmarks: ['ok'] }).length > 0);
  assert.ok(validateGitPushArgs({ bookmarks: [] }).length > 0);

  // Exact argv builders
  const ctx = { config: { jjBin: 'jj' } };
  assert.deepEqual(bookmarkArgv({ action: 'set', name: 'feat/x', revset: '@-' }, ctx), [
    'jj', '--no-pager', '--color=never', 'bookmark', 'set', '-r=@-', 'feat/x',
  ]);
  assert.deepEqual(bookmarkArgv({ action: 'delete', name: 'feat/x' }, ctx), [
    'jj', '--no-pager', '--color=never', 'bookmark', 'delete', 'feat/x',
  ]);
  assert.deepEqual(
    squashArgv({ from: '@', into: '@-', message: 'fold it', keepEmptied: true, paths: ['a.txt'] }, ctx),
    ['jj', '--no-pager', '--color=never', 'squash', '--from=@', '--into=@-', '--message=fold it', '--keep-emptied', '--', 'a.txt'],
  );
  assert.deepEqual(rebaseArgv({ source: '@-', destination: 'trunk()', skipEmptied: true }, ctx), [
    'jj', '--no-pager', '--color=never', 'rebase', '-s=@-', '-d=trunk()', '--skip-emptied',
  ]);
  assert.deepEqual(
    gitPushArgv({ remote: 'origin', bookmarks: ['feat/a', 'feat/b'], dryRun: true }, ctx),
    ['jj', '--no-pager', '--color=never', 'git', 'push', '--remote=origin', '--bookmark=feat/a', '--bookmark=feat/b', '--dry-run'],
  );
});

test('classifyPushError maps stderr patterns to structured categories', () => {
  assert.equal(classifyPushError('Permission denied (publickey).').category, 'auth');
  assert.equal(classifyPushError('fatal: Authentication failed for https://...').category, 'auth');
  assert.equal(classifyPushError('error: failed to push some refs (non-fast-forward)').category, 'rejected');
  assert.equal(classifyPushError('Bookmark feat@origin has moved; fetch first').category, 'rejected');
  assert.equal(classifyPushError("Error: Won't push commit abc since it contains conflicts").category, 'conflicts');
  assert.equal(classifyPushError("Error: Won't push commit abc since it has no description\nHint: Rejected commit: xyz").category, 'empty_description');
  assert.equal(classifyPushError("Error: Won't push commit abc since it has no author and/or committer set\nHint: Rejected commit: xyz").category, 'missing_author');
  assert.equal(classifyPushError('Error: No git remotes to push to').category, 'no_remote');
  assert.equal(classifyPushError('fatal: Could not resolve host: github.com').category, 'network');
  assert.equal(classifyPushError('fatal: Could not resolve host: github.com').retryable, true);
  assert.equal(classifyPushError('some mysterious error').category, 'unknown');
});

test('parseLandArgs parses bookmark, remote, quoted message, dry-run, and rejects invalid flags', () => {
  assert.deepEqual(parseLandArgs('feat/ship --remote origin -m "ship the feature" --dry-run'), {
    ok: true,
    bookmark: 'feat/ship',
    remote: 'origin',
    message: 'ship the feature',
    dryRun: true,
  });
  assert.deepEqual(parseLandArgs(''), { ok: true, bookmark: null, remote: null, message: null, dryRun: false });
  assert.equal(parseLandArgs('--unknown').ok, false);
  assert.equal(parseLandArgs('feat --remote -bad').ok, false);
  assert.equal(parseLandArgs('-m "unterminated').ok, false);
  assert.equal(parseLandArgs('bad..bookmark').ok, false);
});

test('approval previews and TUI prompt clearly show shipping argv and enforce remote push confirmation', () => {
  assert.ok(SLASH_COMMANDS.some((c) => c.name === '/land'));

  const sqLines = approvalPreview({
    tier: 'process',
    tool: 'jj_squash',
    argv: ['jj', '--no-pager', '--color=never', 'squash', '--from=@', '--into=@-', '--use-destination-message'],
    args: { from: '@', into: '@-', useDestinationMessage: true, paths: ['a.txt'] },
  });
  assert.ok(sqLines.some((l) => l.kind === 'cmd' && l.text.includes('jj --no-pager --color=never squash')));
  assert.ok(sqLines.some((l) => l.kind === 'meta' && l.text.includes('fold: @ -> @-')));
  assert.ok(sqLines.some((l) => l.kind === 'meta' && l.text.includes('paths: a.txt')));

  const pushReq = {
    tier: 'process',
    tool: 'jj_git_push',
    remoteMutating: true,
    argv: ['jj', '--no-pager', '--color=never', 'git', 'push', '--remote=origin', '--bookmark=feat/x'],
    args: { remote: 'origin', bookmarks: ['feat/x'] },
  };
  const pushLines = approvalPreview(pushReq);
  assert.equal(pushLines[0].kind, 'del');
  assert.match(pushLines[0].text, /REMOTE MUTATION/);
  assert.ok(pushLines.some((l) => l.kind === 'cmd' && l.text.includes('git push --remote=origin --bookmark=feat/x')));

  assert.match(describeApproval(pushReq), /REMOTE PUSH/);
  assert.equal(approvalChoice({ key: 'text', text: 'y' }, pushReq), 'allow_once');
  assert.equal(approvalChoice({ key: 'text', text: 'a' }, pushReq), undefined, 'a must not approve remote push');
  assert.equal(approvalChoice({ key: 'text', text: 'n' }, pushReq), 'deny');
});

// ---------- 2. Real jj integration: jj_bookmark, jj_squash, jj_rebase ----------

test('jj_bookmark creates, moves (set), deletes bookmarks, rejects multi-rev revsets, and validates replay', { skip: !HAS_JJ }, async () => {
  const { repo, sessionDir, jj, cleanup } = initRepoWithRemote();
  try {
    writeFileSync(join(repo, 'a.txt'), 'v1\n');
    assert.equal(jj(['commit', '-m', 'first']).status, 0);
    writeFileSync(join(repo, 'b.txt'), 'v2\n');
    assert.equal(jj(['commit', '-m', 'second']).status, 0);

    const prompts = [];
    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj'],
      provider: 'mock',
      sessionPath: join(sessionDir, 'bookmark.jsonl'),
      approvalPrompt: async (req) => {
        prompts.push({ tool: req.tool, argv: req.argv, remoteMutating: req.remoteMutating });
        return 'allow_once';
      },
      script: [
        // Invalid bookmark name fails schema/semantic validation BEFORE prompting
        { kind: 'stream', toolCalls: [{ id: 'b0', name: 'jj_bookmark', argsRaw: JSON.stringify({ action: 'create', name: '--bad' }) }] },
        // Create on @-
        { kind: 'stream', toolCalls: [{ id: 'b1', name: 'jj_bookmark', argsRaw: JSON.stringify({ action: 'create', name: 'feat/demo', revset: '@-' }) }] },
        // Multi-rev revset rejected inside execute
        { kind: 'stream', toolCalls: [{ id: 'b2', name: 'jj_bookmark', argsRaw: JSON.stringify({ action: 'set', name: 'feat/demo', revset: '@- | @--' }) }] },
        // Move backwards to @--
        { kind: 'stream', toolCalls: [{ id: 'b3', name: 'jj_bookmark', argsRaw: JSON.stringify({ action: 'set', name: 'feat/demo', revset: '@--' }) }] },
        // Delete bookmark
        { kind: 'stream', toolCalls: [{ id: 'b4', name: 'jj_bookmark', argsRaw: JSON.stringify({ action: 'delete', name: 'feat/demo' }) }] },
        { kind: 'stream', text: 'bookmark lifecycle done' },
      ],
    });
    const res = await rt.run({ text: 'manage bookmarks' });
    assert.equal(res.ok, true);
    assert.equal(prompts.length, 4, 'invalid --bad call rejected before prompting; 4 valid calls gated');
    assert.ok(prompts.every((p) => p.remoteMutating === false));

    const results = rt.session.find('tool/result').map((e) => e.data);
    assert.equal(results[0].isError, true);
    assert.match(results[0].content, /TOOL_SCHEMA_INVALID/);
    assert.equal(results[1].isError, false);
    assert.equal(results[2].isError, true);
    assert.match(results[2].content, /exactly one revision/);
    assert.equal(results[3].isError, false);
    assert.equal(results[4].isError, false);
    assert.equal(jj(['bookmark', 'list', 'feat/demo']).stdout.trim(), '');
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    cleanup();
  }
});

test('jj_squash folds changes with foldedFiles preview, catches missing combined description, and validates replay', { skip: !HAS_JJ }, async () => {
  const { repo, sessionDir, jj, cleanup } = initRepoWithRemote();
  try {
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    assert.equal(jj(['commit', '-m', 'base commit']).status, 0);
    writeFileSync(join(repo, 'fold.txt'), 'folded content\n');
    assert.equal(jj(['describe', '-m', 'wip commit']).status, 0);

    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj'],
      provider: 'mock',
      sessionPath: join(sessionDir, 'squash.jsonl'),
      approvalPrompt: async () => 'allow_once',
      script: [
        // Fold @ into @- keeping destination message
        {
          kind: 'stream',
          toolCalls: [{ id: 's1', name: 'jj_squash', argsRaw: JSON.stringify({ from: '@', into: '@-', useDestinationMessage: true }) }],
        },
        { kind: 'stream', text: 'squashed cleanly' },
      ],
    });
    const res = await rt.run({ text: 'squash changes' });
    assert.equal(res.ok, true);

    const result = rt.session.find('tool/result')[0].data;
    assert.equal(result.isError, false);
    assert.match(result.content, /"foldedFiles":\[\{"path":"fold\.txt","status":"A"\}\]/);
    assert.match(result.content, /"hasConflicts":false/);

    // Verify fold.txt is now part of @- (parent commit)
    const parentFiles = jj(['diff', '--summary', '-r=@-']).stdout;
    assert.match(parentFiles, /fold\.txt/);
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    cleanup();
  }
});

test('jj_rebase rejects dangerous revsets pre-prompt, rebases cleanly, and surfaces conflicts structurally', { skip: !HAS_JJ }, async () => {
  const { repo, sessionDir, jj, cleanup } = initRepoWithRemote();
  try {
    writeFileSync(join(repo, 'shared.txt'), 'base\n');
    assert.equal(jj(['commit', '-m', 'root-base']).status, 0);
    assert.equal(jj(['bookmark', 'set', 'main', '-r=@-']).status, 0);

    // Branch A: modifies shared.txt
    writeFileSync(join(repo, 'shared.txt'), 'branch A\n');
    assert.equal(jj(['commit', '-m', 'branch-a']).status, 0);
    assert.equal(jj(['bookmark', 'set', 'branch-a', '-r=@-']).status, 0);

    // Branch B off main: also modifies shared.txt (will conflict when rebased onto branch-a)
    assert.equal(jj(['new', 'main']).status, 0);
    writeFileSync(join(repo, 'shared.txt'), 'branch B\n');
    assert.equal(jj(['commit', '-m', 'branch-b']).status, 0);
    assert.equal(jj(['bookmark', 'set', 'branch-b', '-r=@-']).status, 0);

    let prompts = 0;
    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj'],
      provider: 'mock',
      sessionPath: join(sessionDir, 'rebase.jsonl'),
      approvalPrompt: async () => {
        prompts++;
        return 'allow_once';
      },
      script: [
        // Dangerous revset all() must be rejected BEFORE approval prompt
        { kind: 'stream', toolCalls: [{ id: 'r0', name: 'jj_rebase', argsRaw: JSON.stringify({ source: 'all()', destination: 'main' }) }] },
        // Rebase branch-b onto branch-a -> succeeds with structured conflicts
        { kind: 'stream', toolCalls: [{ id: 'r1', name: 'jj_rebase', argsRaw: JSON.stringify({ source: 'branch-b', destination: 'branch-a' }) }] },
        { kind: 'stream', text: 'rebased with conflict reported' },
      ],
    });
    const res = await rt.run({ text: 'rebase branch-b onto branch-a' });
    assert.equal(res.ok, true);
    assert.equal(prompts, 1, 'dangerous all() rejected pre-prompt; only safe rebase prompted');

    const results = rt.session.find('tool/result').map((e) => e.data);
    assert.equal(results[0].isError, true);
    assert.match(results[0].content, /all\(\) selects the entire repository/);
    assert.equal(results[1].isError, false);
    assert.match(results[1].content, /"hasConflicts":true/);
    assert.match(results[1].content, /"shared\.txt"/);
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    cleanup();
  }
});

// ---------- 3. Remote-mutation guard & real jj_git_push against bare git remote ----------

test('jj_git_push is NEVER auto-approved by --permission-mode bypass, --yes, or --auto-exec', { skip: !HAS_JJ || !HAS_GIT }, async () => {
  const { repo, sessionDir, jj, git, cleanup } = initRepoWithRemote();
  try {
    writeFileSync(join(repo, 'ship.txt'), 'hello\n');
    assert.equal(jj(['commit', '-m', 'ready to ship']).status, 0);
    assert.equal(jj(['bookmark', 'set', 'feat/guarded', '-r=@-']).status, 0);

    const scriptPath = join(sessionDir, 'push-script.json');
    writeFileSync(
      scriptPath,
      JSON.stringify([
        {
          kind: 'stream',
          toolCalls: [{ id: 'p1', name: 'jj_git_push', argsRaw: JSON.stringify({ remote: 'origin', bookmarks: ['feat/guarded'] }) }],
        },
        { kind: 'stream', text: 'push was blocked' },
      ]),
    );

    const out = [];
    const err = [];
    const code = await runCli(
      [
        'run',
        'push feat/guarded',
        '--provider', 'mock',
        '--script', scriptPath,
        '--workspace', repo,
        '--session-dir', sessionDir,
        '--config', 'none',
        '--permission-mode', 'bypass',
        '--yes',
        '--auto-exec',
        '--output-format', 'stream-json',
      ],
      {
        stdin: new PassThrough(),
        stdout: { write: (s) => out.push(String(s)) },
        stderr: { write: (s) => err.push(String(s)) },
      },
    );
    assert.equal(code, 0);
    const events = out.join('').trim().split('\n').map((l) => JSON.parse(l));
    const toolRes = events.find((e) => e.type === 'tool/result');
    assert.equal(toolRes.data.denied, true, 'jj_git_push must be denied in non-interactive bypass/--yes/--auto-exec');
    const decision = events.find((e) => e.type === 'permission/decision' && e.data.tool === 'jj_git_push');
    assert.equal(decision.data.decision, 'deny');
    assert.equal(decision.data.remoteMutating, true);

    // Remote must NOT have received the branch
    const remoteRef = git(['rev-parse', '--verify', 'refs/heads/feat/guarded']);
    assert.notEqual(remoteRef.status, 0, 'remote must stay untouched when push is denied');
  } finally {
    cleanup();
  }
});

test('jj_git_push pushes to a real git remote when explicitly approved and classifies structured errors', { skip: !HAS_JJ || !HAS_GIT }, async () => {
  const { repo, sessionDir, jj, git, cleanup } = initRepoWithRemote();
  try {
    writeFileSync(join(repo, 'a.txt'), 'content\n');
    // Un-described commit first (triggers empty_description)
    assert.equal(jj(['bookmark', 'set', 'feat/push-test', '-r=@']).status, 0);

    const seenReqs = [];
    const rt = createRuntime({
      workspaceRoot: repo,
      jjBin: JJ_BIN,
      execAllowlist: ['jj'],
      provider: 'mock',
      configPath: 'none',
      sessionPath: join(sessionDir, 'push.jsonl'),
      approvalPrompt: async (req) => {
        seenReqs.push({ tool: req.tool, remoteMutating: req.remoteMutating, argv: req.argv });
        return 'allow_once';
      },
      script: [
        // 1. Fails with empty_description
        { kind: 'stream', toolCalls: [{ id: 'p1', name: 'jj_git_push', argsRaw: JSON.stringify({ remote: 'origin', bookmarks: ['feat/push-test'] }) }] },
        // 2. Fails with no_remote
        { kind: 'stream', toolCalls: [{ id: 'p2', name: 'jj_git_push', argsRaw: JSON.stringify({ remote: 'nonexistent', bookmarks: ['feat/push-test'] }) }] },
        // 3. Describe commit, then push cleanly
        { kind: 'stream', toolCalls: [{ id: 'd1', name: 'jj_describe', argsRaw: JSON.stringify({ message: 'feat: initial ship' }) }] },
        { kind: 'stream', toolCalls: [{ id: 'p3', name: 'jj_git_push', argsRaw: JSON.stringify({ remote: 'origin', bookmarks: ['feat/push-test'] }) }] },
        { kind: 'stream', text: 'pushed feat/push-test' },
      ],
    });
    const res = await rt.run({ text: 'push bookmark' });
    assert.equal(res.ok, true);

    const pushReqs = seenReqs.filter((r) => r.tool === 'jj_git_push');
    assert.equal(pushReqs.length, 3);
    assert.ok(pushReqs.every((r) => r.remoteMutating === true));

    const results = rt.session.find('tool/result').map((e) => e.data);
    assert.equal(results[0].isError, true);
    assert.match(results[0].content, /"category":"empty_description"/);
    assert.match(results[0].content, /JJ_PUSH_EMPTY_DESCRIPTION/);

    assert.equal(results[1].isError, true);
    assert.match(results[1].content, /"category":"no_remote"/);

    assert.equal(results[2].isError, false);
    assert.equal(results[3].isError, false);

    // Verify commit landed in the bare remote
    const ref = git(['rev-parse', '--verify', 'refs/heads/feat/push-test']);
    assert.equal(ref.status, 0, 'bookmark must exist in bare git remote');
    assert.equal(validateReplay(rt.session.entries()).ok, true);
  } finally {
    cleanup();
  }
});

// ---------- 4. `/land` slash command in `jjh tui` and `jjh chat` ----------

test('jjh tui /land describes, checkpoints, prints plan, confirms explicitly (never bypassed), and pushes', { skip: !HAS_JJ || !HAS_GIT }, async () => {
  const { repo, sessionDir, git, cleanup } = initRepoWithRemote();
  try {
    writeFileSync(join(repo, 'feature.txt'), 'shipped via /land\n');
    const stdin = new FakeInput();
    const stdout = new FakeOutput(110, 32);

    const tuiPromise = runTui({
      options: {
        workspaceRoot: repo,
        sessionPath: join(sessionDir, 'tui-land.jsonl'),
        provider: 'mock',
        jjBin: JJ_BIN,
        execAllowlist: ['jj'],
        permissionMode: 'bypass',
        configPath: 'none',
      },
      opts: { 'permission-mode': 'bypass', yes: true },
      io: { stdin, stdout },
    });

    await tick(30);
    // 1. Run /land with dirty edit -> describes, checkpoints, shows plan + REMOTE PUSH approval prompt
    stdin.send('/land feat/tui-land --remote origin -m "feat: tui land"\r');
    await waitFor(() => stdout.text().includes('REMOTE PUSH') && stdout.text().includes('land plan'));

    // Deny with 'n': local checkpoint survives, nothing pushed
    stdin.send('n');
    await waitFor(() => stdout.text().includes('land cancelled'));
    assert.notEqual(git(['rev-parse', '--verify', 'refs/heads/feat/tui-land']).status, 0, 'denied /land must not push');

    // 2. Run /land again with --dry-run (no confirmation prompt, nothing pushed)
    stdin.send('/land feat/tui-land --remote origin --dry-run\r');
    await waitFor(() => stdout.text().includes('land dry-run complete'));
    assert.notEqual(git(['rev-parse', '--verify', 'refs/heads/feat/tui-land']).status, 0);

    // 3. Run /land and confirm with 'y' -> sets bookmark and pushes to remote
    const lenBefore = stdout.text().length;
    stdin.send('/land feat/tui-land --remote origin\r');
    await waitFor(() => stdout.text().slice(lenBefore).includes('REMOTE PUSH'));
    stdin.send('y');
    await waitFor(() => stdout.text().includes('landed feat/tui-land -> origin'));

    // Exit cleanly and validate replay
    stdin.send('/exit\r');
    const code = await tuiPromise;
    assert.equal(code, 0);
    assert.equal(git(['rev-parse', '--verify', 'refs/heads/feat/tui-land']).status, 0, 'confirmed /land must push bookmark');

    const entries = readFileSync(join(sessionDir, 'tui-land.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(validateReplay(entries).ok, true);
  } finally {
    cleanup();
  }
});

test('jjh chat /land fails closed in non-TTY and pushes on explicit TTY confirmation', { skip: !HAS_JJ || !HAS_GIT }, async () => {
  const { repo, sessionDir, git, cleanup } = initRepoWithRemote();
  try {
    writeFileSync(join(repo, 'chat-ship.txt'), 'from chat\n');

    // 1. Non-TTY pipe: describes + checkpoints + prints plan, then denies push fail-closed
    {
      const stdin = new PassThrough();
      stdin.end('/land feat/chat-land --remote origin -m "feat: chat land"\n/exit\n');
      const out = [];
      const err = [];
      const code = await runCli(
        ['chat', '--provider', 'mock', '--workspace', repo, '--session-dir', sessionDir, '--config', 'none', '--permission-mode', 'bypass', '--yes'],
        { stdin, stdout: { write: (s) => out.push(String(s)) }, stderr: { write: (s) => err.push(String(s)) } },
      );
      assert.equal(code, 0);
      assert.match(out.join(''), /land plan/);
      assert.match(out.join(''), /land cancelled/);
      assert.notEqual(git(['rev-parse', '--verify', 'refs/heads/feat/chat-land']).status, 0);
    }

    // 2. Interactive TTY confirmation ('y'): sets bookmark and pushes to remote
    {
      const stdin = new PassThrough();
      stdin.isTTY = true;
      const out = [];
      const err = [];
      const chatPromise = runCli(
        ['chat', '--provider', 'mock', '--workspace', repo, '--session-dir', sessionDir, '--config', 'none'],
        { stdin, stdout: { write: (s) => out.push(String(s)) }, stderr: { write: (s) => err.push(String(s)) } },
      );
      await waitFor(() => err.join('').includes('jjh> '));
      stdin.write('/land feat/chat-land --remote origin\n');
      await waitFor(() => err.join('').includes('Approve REMOTE PUSH'));
      stdin.write('y\n');
      await waitFor(() => out.join('').includes('landed feat/chat-land -> origin'));
      stdin.write('/exit\n');
      stdin.end();
      const code = await chatPromise;
      assert.equal(code, 0);
      assert.equal(git(['rev-parse', '--verify', 'refs/heads/feat/chat-land']).status, 0);
    }
  } finally {
    cleanup();
  }
});
