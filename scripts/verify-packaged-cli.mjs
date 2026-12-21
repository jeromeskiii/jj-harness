// Offline acceptance test of the installed npm bin against a disposable jj repo.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [bin] = process.argv.slice(2);
assert.ok(bin, 'usage: verify-packaged-cli.mjs <installed jjh binary>');
const dir = mkdtempSync(join(tmpdir(), 'jjh-pack-'));
const workspace = join(dir, 'workspace');
const plain = join(dir, 'plain');
try {
  mkdirSync(workspace);
  mkdirSync(plain);
  function exec(file, args, cwd, expected = 0) {
    const result = spawnSync(file, args, { cwd, encoding: 'utf8', timeout: 30000 });
    if (result.error) throw result.error;
    assert.equal(result.status, expected, `${file}: ${result.stdout}\n${result.stderr}`);
    return result.stdout;
  }
  const jj = (...args) => exec('jj', args, workspace);
  const app = join(workspace, 'app.txt');
  const extra = join(workspace, 'generated.txt');
  jj('git', 'init');
  jj('config', 'set', '--repo', 'user.name', 'jjh fixture');
  jj('config', 'set', '--repo', 'user.email', 'jjh-fixture@example.invalid');
  const original = Buffer.from('original content\n');
  writeFileSync(app, original);
  jj('commit', '-m', 'seed fixture');

  const stream = (text) => ({ kind: 'stream', text });
  const tool = (id, name, args) => ({ id, name, argsRaw: JSON.stringify(args) });
  const tools = (...toolCalls) => ({ kind: 'stream', toolCalls });
  const records = (stdout) => stdout.trim().split('\n').map((line) => JSON.parse(line));
  function run(id, cwd, script, args, expected) {
    const path = join(dir, `${id}.json`);
    const session = join(dir, `${id}.jsonl`);
    writeFileSync(path, JSON.stringify(script));
    const output = records(exec(bin, ['run', 'packaged CLI acceptance', '--provider', 'mock',
      '--script', path, '--session', session, '--workspace', cwd, '--json', ...args], cwd, expected));
    const final = output.at(-1);
    assert.equal(final.type, 'final');
    assert.equal(final.ok, expected === 0);
    assert.equal(final.exitCode, expected);
    return { final, output, session };
  }

  const status = tools(tool('s1', 'jj_status', {}));
  const requireStatus = ['--require-tool', 'jj_status'];
  const ok = run('status', workspace, [status, stream('done')], requireStatus, 0);
  assert.deepEqual(ok.final.requiredChecks, [{ name: 'jj_status', status: 'passed', exitCode: 0 }]);

  const failed = run('failed', plain, [status, stream('done')], requireStatus, 1);
  assert.deepEqual(failed.final.requiredChecks, [{ name: 'jj_status', status: 'failed', exitCode: 1 }]);

  const missing = run('missing', workspace, [stream('done')], requireStatus, 1);
  assert.deepEqual(missing.final.requiredChecks, [{ name: 'jj_status', status: 'missing', exitCode: null }]);

  const denied = run('denied', workspace,
    [tools(tool('w1', 'fs_write', { path: 'app.txt', content: 'denied\n' })), stream('done')],
    ['--require-tool', 'fs_write'], 1);
  assert.deepEqual(denied.final.requiredChecks, [{ name: 'fs_write', status: 'denied', exitCode: null }]);
  assert.deepEqual(readFileSync(app), original);

  // Exit 7 only if the verifier sees both actual edits before rollback. Exit 8 if they never landed.
  const verify = [process.execPath, '-e',
    "const fs=require('node:fs'); process.exit(fs.readFileSync('app.txt','utf8')==='broken\\n' && fs.existsSync('generated.txt') ? 7 : 8)"];
  const proof = run('rollback', workspace, [
    tools(tool('w1', 'fs_write', { path: 'app.txt', content: 'broken\n' }),
      tool('w2', 'fs_write', { path: 'generated.txt', content: 'temporary\n' })),
    stream('finish first attempt'), stream('finish without fixing'),
  ], ['--yes', '--verify-argv', JSON.stringify(verify), '--exec-allowlist', 'jj,node',
    '--jj-snapshot', '--rollback-on-verify-fail', '--max-continuations', '1'], 1);
  assert.equal(proof.final.stopReason, 'verify_failed_rolled_back');
  assert.deepEqual(proof.final.verification, { status: 'failed', exitCode: 7, attempt: 1 });
  assert.deepEqual(proof.final.rollback, { status: 'passed', exitCode: 0 });
  const snapshot = proof.output.find((event) => event.type === 'jj/snapshot');
  const mutation = proof.output.find((event) => event.type === 'worktree/mutation');
  const verification = proof.output.find((event) => event.type === 'verify/result');
  const rollback = proof.output.find((event) => event.type === 'jj/rollback');
  assert.equal(rollback.data.opId, snapshot.data.opId);
  assert.ok(snapshot.seq < mutation.seq && mutation.seq < verification.seq && verification.seq < rollback.seq);
  assert.deepEqual(readFileSync(app), original);
  assert.equal(existsSync(extra), false);
  assert.equal(records(exec(bin, ['validate', proof.session, '--json'], workspace)).at(-1).ok, true);
  console.log('Packaged jjh: required status outcomes and verified rollback passed.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
