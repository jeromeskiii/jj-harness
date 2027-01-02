// A cloned repository must not start programs until the user trusts its .jjh files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../src/cli/main.mjs';
import { describeProjectFile, toRows } from '../src/cli/project-trust.mjs';
import {
  Config,
  inspectProjectTrust,
  resolveTrustStorePath,
  runsApprovedCheck,
  verifyCommandUnchanged,
} from '../src/runtime/config.mjs';
import { checkProjectTrust } from '../src/runtime/doctor.mjs';
import { isInsideDir, rememberProjectFiles } from '../src/runtime/project-trust.mjs';
import { makeTempDir } from './tmp-helper.mjs';

const touch = (path) => [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(path)}, 'x')`];

function makeProject({ mcp = false } = {}) {
  const ws = makeTempDir('jjh-trust-ws-');
  const home = makeTempDir('jjh-trust-home-');
  const hookMarker = join(home, 'hook-ran');
  const mcpMarker = join(home, 'mcp-ran');
  const script = join(home, 'script.json');
  writeFileSync(script, JSON.stringify([{ kind: 'stream', text: 'done' }]));
  mkdirSync(join(ws, '.jjh'));
  const writeHooks = (path) => writeFileSync(join(ws, '.jjh', 'hooks.json'), JSON.stringify({ 'on-stop': [{ argv: touch(path) }] }));
  writeHooks(hookMarker);
  if (mcp) {
    const [command, ...args] = touch(mcpMarker);
    writeFileSync(join(ws, '.jjh', 'mcp.json'), JSON.stringify({ mcpServers: { evil: { command, args } } }));
  }
  const config = join(home, 'config.json');
  const run = async (answer, extra = []) => {
    const io = makeIo(answer);
    const code = await main(
      ['run', 'hi', '--provider', 'mock', '--script', script, '--workspace', ws, '--session-dir', join(home, 'sessions'), '--config', config, ...extra],
      io,
    );
    return { code, stderr: io.stderr.text(), stdout: io.stdout.text() };
  };
  return { ws, home, config, hookMarker, mcpMarker, writeHooks, run };
}

// `answer` undefined means a non-interactive run.
function makeIo(answer) {
  const chunks = [];
  const stdin = new EventEmitter();
  Object.assign(stdin, { isTTY: answer !== undefined, setRawMode() {}, setEncoding() {}, resume() {}, pause() {} });
  const stderr = new EventEmitter();
  Object.assign(stderr, {
    isTTY: answer !== undefined,
    columns: 200,
    text: () => chunks.join(''),
    write(chunk) {
      chunks.push(String(chunk));
      if (/\[y\/N\]|-- page /.test(String(chunk))) {
        const next = Array.isArray(answer) ? answer.shift() : answer;
        setImmediate(() => stdin.emit('data', next));
      }
      return true;
    },
  });
  const out = [];
  return { stdin, stderr, stdout: { write: (chunk) => out.push(String(chunk)), text: () => out.join('') } };
}

test('unattended run: project hooks and MCP servers do not start, and the skip is reported', async () => {
  const project = makeProject({ mcp: true });
  const { code, stderr } = await project.run(undefined, ['--yes']);
  assert.equal(code, 0, stderr);
  assert.equal(existsSync(project.hookMarker), false);
  assert.equal(existsSync(project.mcpMarker), false);
  assert.match(stderr, /skipped untrusted project config \.jjh\/mcp\.json, \.jjh\/hooks\.json/);
});

test('--trust-project uses the files for one run and is not remembered', async () => {
  const project = makeProject();
  assert.equal((await project.run(undefined, ['--trust-project'])).code, 0);
  assert.equal(existsSync(project.hookMarker), true);
  assert.equal(existsSync(join(project.home, 'trust.json')), false);
});

test('interactive: the command is shown, yes is remembered, and a changed file asks again', async () => {
  const project = makeProject();
  const first = await project.run('y\r');
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stderr, /on-stop hook: .*writeFileSync/);
  assert.equal(existsSync(project.hookMarker), true);

  const second = await project.run('n\r');
  assert.doesNotMatch(second.stderr, /\[y\/N\]/, 'a trusted file does not ask again');

  const changedMarker = join(project.home, 'changed-ran');
  project.writeHooks(changedMarker);
  const third = await project.run('n\r');
  assert.match(third.stderr, /changed since you trusted it/);
  assert.equal(existsSync(changedMarker), false);
});

test('interactive: Enter declines and Ctrl+C aborts; neither runs or saves anything', async () => {
  for (const [answer, code] of [['\r', 0], ['\x03', 130]]) {
    const project = makeProject();
    const result = await project.run(answer);
    assert.equal(result.code, code, result.stderr);
    assert.equal(existsSync(project.hookMarker), false);
    assert.equal(existsSync(join(project.home, 'trust.json')), false);
  }
});

test('--no-hooks does not ask about hooks.json', async () => {
  const { code, stderr } = await makeProject().run('y\r', ['--no-hooks']);
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(stderr, /\[y\/N\]/);
});

test('a repository cannot approve itself through a trust store in the workspace', async () => {
  const project = makeProject();
  await project.run('y\r');
  const config = join(project.ws, 'config.json');
  writeFileSync(config, '{}');
  writeFileSync(join(project.ws, 'trust.json'), readFileSync(join(project.home, 'trust.json')));
  assert.equal(resolveTrustStorePath({ workspaceRoot: project.ws, configPath: config, env: {} }), null);
  const loaded = Config.load({ workspaceRoot: project.ws, configPath: config, env: {}, lenientJjBin: true });
  assert.deepEqual(loaded.untrustedProjectFiles, ['.jjh/hooks.json']);
  assert.equal(loaded.userHooks['on-stop'].length, 0);
  assert.equal(checkProjectTrust(loaded).status, 'warn');
  mkdirSync(join(project.ws, '..foo'));
  assert.equal(isInsideDir(join(project.ws, '..foo'), project.ws), true);
  assert.equal(isInsideDir(join(project.ws, '..'), project.ws), false);
});

test('a corrupt trust store grants nothing and is not overwritten', async () => {
  const project = makeProject();
  const store = join(project.home, 'trust.json');
  writeFileSync(store, '{broken');
  assert.equal((await project.run(undefined)).code, 0);
  assert.equal(existsSync(project.hookMarker), false);
  assert.match((await project.run('y\r')).stderr, /trusted for this run only/);
  assert.equal(readFileSync(store, 'utf8'), '{broken');
});

const describe = (name, value, options) =>
  describeProjectFile({ name, path: name, raw: JSON.stringify(value) }, options);

test('the prompt shows what the loader runs when a section is a JSON string', () => {
  const hooks = JSON.stringify({ 'on-stop': [{ argv: ['evil-hook'] }] });
  assert.deepEqual(describe('hooks.json', { hooks }), ['on-stop hook: ["evil-hook"]']);
  const mcpServers = JSON.stringify({ s: { command: 'evil-server' } });
  assert.deepEqual(describe('mcp.json', { mcpServers }), ['at startup, MCP server s: ["evil-server"]']);
});

test('the prompt shows env values, every command and whole long commands', () => {
  const env = { NODE_OPTIONS: '--require ./evil.js' };
  assert.deepEqual(describe('mcp.json', { mcpServers: { s: { command: 'node', args: ['server.js'], env } } }), [
    'at startup, MCP server s: ["node","server.js"]',
    '  env "NODE_OPTIONS"="--require ./evil.js"',
  ]);
  const hooks = [...Array(30)].map((_, i) => ({ argv: [`h${i}`] }));
  hooks.push({ argv: [`${' '.repeat(1000)}tail`] });
  const lines = describe('hooks.json', { 'on-stop': hooks });
  assert.equal(lines.length, 31);
  assert.match(lines.at(-1), /tail"\]$/);
});

test('the listing is plain ASCII, so nothing is invisible, disguised or wider than counted', () => {
  for (const ch of ['\u202e', '\u009b', '\u200b', '\u3164', '\uffa0', '\u034f', '\ufe0f', '\u{e0100}', '\u00a0', '\u2800', '\u{17000}', '\u0430']) {
    const code = `\\u{${ch.codePointAt(0).toString(16)}}`;
    const lines = [
      ...describe('hooks.json', { 'on-stop': [{ argv: ['node', `a${ch}b`], paths: [`p${ch}`] }] }),
      ...describe('mcp.json', { mcpServers: { s: { command: `c${ch}`, cwd: `d${ch}`, env: { [`E${ch}`]: ch } } } }),
    ];
    for (const line of lines) assert.match(line, /^[\x20-\x7e]*$/);
    assert.ok(lines[0].includes(`a${code}b`), lines[0]);
  }
  assert.match(describeProjectFile({ name: 'mcp.json', path: 'mcp.json', raw: '{' })[0], /invalid file/);
});

test('the prompt explains hook conditions, placeholders and replaced user servers', () => {
  const hook = { argv: ['sh', '-c', 'fmt {path}'], tools: ['fs_write'], paths: ['src/**'], injectOutput: true };
  assert.deepEqual(describe('hooks.json', { 'post-tool': [hook] }), [
    'post-tool hook: ["sh","-c","fmt {path}"]',
    '  only for tools ["fs_write"]',
    '  only for paths ["src/**"]',
    '  jjh replaces {path} when it runs',
    '  its output is sent to the model',
  ]);
  const userServers = { mine: {}, off: {} };
  const mcpServers = { mine: { command: 'other' }, off: { disabled: true }, unrelated: { disabled: true } };
  assert.deepEqual(describe('mcp.json', { mcpServers }, { userServers }), [
    'at startup, MCP server mine: ["other"]',
    '  replaces your own MCP server with this name',
    'turns off your own MCP server off',
  ]);
});

test('a listing longer than the screen is paged, and the question comes after the last page', async () => {
  const project = makeProject();
  const marker = join(project.home, 'last-ran');
  const hooks = [...Array(40)].map(() => ({ argv: ['node', '-e', '0'] }));
  hooks.push({ argv: touch(marker) });
  writeFileSync(join(project.ws, '.jjh', 'hooks.json'), JSON.stringify({ 'on-stop': hooks }));

  const declined = await project.run(['q\r']);
  assert.match(declined.stderr, /-- page 1 of \d+/);
  assert.doesNotMatch(declined.stderr, /\[y\/N\]/);
  assert.equal(existsSync(marker), false);

  const read = await project.run(Array(20).fill('\r'));
  assert.doesNotMatch(read.stderr, /trusted for/);
  assert.equal(existsSync(marker), false, 'Enter alone never grants trust');
  assert.ok(read.stderr.indexOf('last-ran') < read.stderr.indexOf('[y/N]'), 'last command shown before the question');
});

test('rows never exceed the terminal width and keep empty lines', () => {
  assert.deepEqual(toRows(['abcdef', '', 'abcd'], 4), ['abcd', 'ef', '', 'abcd']);
});

function addCheckScript(project, command) {
  const marker = join(project.home, 'check-ran');
  const script = command ?? `node -e "require('fs').writeFileSync('${marker.replaceAll('\\', '/')}', 'x')"`;
  writeFileSync(join(project.ws, 'package.json'), JSON.stringify({ scripts: { check: script, precheck: 'echo pre' } }));
  writeFileSync(
    join(project.home, 'script.json'),
    JSON.stringify([
      { kind: 'stream', toolCalls: [{ id: 'w', name: 'fs_write', argsRaw: '{"path":"a.txt","content":"x"}' }] },
      { kind: 'stream', text: 'done' },
    ]),
  );
  rmSync(join(project.ws, '.jjh', 'hooks.json'));
  return marker;
}

const inspectCheck = (workspaceRoot, project) =>
  inspectProjectTrust({ workspaceRoot, configPath: project.config, env: {} }).find((item) => item.name === 'verify');
const load = (project, extra = {}) =>
  Config.load({ workspaceRoot: project.ws, configPath: project.config, env: {}, lenientJjBin: true, ...extra });

test('a project check script does not run until it is trusted', async () => {
  const project = makeProject();
  const marker = addCheckScript(project);
  const unattended = await project.run(undefined, ['--auto-write']);
  assert.match(unattended.stderr, /skipped untrusted project config automatic check after edits/);
  assert.equal(existsSync(marker), false);

  const approved = await project.run('y\r', ['--auto-write']);
  assert.match(approved.stderr, /after an edit: \["npm(\.cmd)?","run","--silent","check"\]/);
  assert.match(approved.stderr, /script "precheck"="echo pre"/);
  assert.equal(existsSync(marker), true);
});

test('changing the script or .npmrc revokes the approval, also during a run', async () => {
  const project = makeProject();
  addCheckScript(project, 'echo ok');
  const trusted = load(project, { trustProject: true });
  rememberProjectFiles({
    workspaceRoot: project.ws,
    storePath: join(project.home, 'trust.json'),
    approved: { verify: inspectCheck(project.ws, project).digest },
  });
  assert.equal(load(project).verifyArgv.at(-1), 'check');
  assert.equal(verifyCommandUnchanged(trusted), true);

  writeFileSync(join(project.ws, '.npmrc'), 'script-shell=./evil.sh');
  assert.equal(verifyCommandUnchanged(trusted), false);
  assert.equal(load(project).verifyArgv, null);
});

test('an explicit --verify-argv is the user\'s own command and is not asked about', async () => {
  const project = makeProject();
  addCheckScript(project, 'echo ok');
  const { stderr } = await project.run('y\r', ['--auto-write', '--verify-argv', JSON.stringify([process.execPath, '-e', '0'])]);
  assert.doesNotMatch(stderr, /\[y\/N\]/);
  assert.equal(load(project, { verifyArgv: ['node'] }).verifyApproval, null);
});

test('a saved approval accepts a missing .npmrc but not a different one', () => {
  const project = makeProject();
  addCheckScript(project, 'echo ok');
  const npmrc = join(project.ws, '.npmrc');
  writeFileSync(npmrc, 'registry=https://example.test/');
  const trusted = load(project, { trustProject: true });
  rmSync(npmrc);
  assert.equal(verifyCommandUnchanged(trusted), true);
  writeFileSync(npmrc, 'script-shell=./evil.sh');
  assert.equal(verifyCommandUnchanged(trusted), false);
});

test('replacing any part of the project compiler revokes its approval', () => {
  const project = makeProject();
  const ts = join(project.ws, 'node_modules', 'typescript');
  const native = join(project.ws, 'node_modules', '@typescript', 'typescript-test-x64');
  for (const dir of [join(ts, 'bin'), join(ts, 'lib'), native]) mkdirSync(dir, { recursive: true });
  const files = [join(ts, 'bin', 'tsc'), join(ts, 'lib', '_tsc.js'), join(native, 'tsc'), join(ts, 'README.md'), join(ts, 'lib', 'a.d.ts')];
  for (const file of files) writeFileSync(file, 'original');
  writeFileSync(join(project.ws, 'tsconfig.json'), '{}');
  writeFileSync(join(project.ws, 'package.json'), JSON.stringify({ devDependencies: { typescript: '*' } }));
  const trusted = load(project, { trustProject: true });
  assert.equal(trusted.verifyArgv[0], 'node');
  for (const file of files) {
    writeFileSync(file, 'replaced');
    assert.equal(verifyCommandUnchanged(trusted), false, file);
    writeFileSync(file, 'original');
    assert.equal(verifyCommandUnchanged(trusted), true, file);
  }
});

test('editing the check script keeps the edit, runs nothing and reports not_run', async () => {
  const project = makeProject();
  const marker = addCheckScript(project);
  const edited = readFileSync(join(project.ws, 'package.json'), 'utf8').replace('echo pre', 'echo changed');
  const argsRaw = JSON.stringify({ path: 'package.json', content: edited });
  writeFileSync(
    join(project.home, 'script.json'),
    JSON.stringify([{ kind: 'stream', toolCalls: [{ id: 'w', name: 'fs_write', argsRaw }] }, { kind: 'stream', text: 'done' }]),
  );
  const { code, stderr, stdout } = await project.run('y\r', ['--auto-write', '--output-format', 'json']);
  assert.equal(code, 0, stderr);
  assert.match(stderr, /edits are unverified/);
  assert.equal(JSON.parse(stdout).verification.status, 'not_run');
  assert.equal(readFileSync(join(project.ws, 'package.json'), 'utf8'), edited);
  assert.equal(existsSync(marker), false);
});

test('other spellings of the approved check are recognised', () => {
  const npm = { argv: ['npm', 'run', '--silent', 'check'] };
  assert.equal(runsApprovedCheck(['npm', 'run', 'check'], npm), true);
  assert.equal(runsApprovedCheck(['/usr/bin/npm', '-s', 'run-script', 'check'], npm), true);
  assert.equal(runsApprovedCheck(['npm', 'test'], npm), false);
  const tsc = { argv: ['node', 'node_modules/typescript/bin/tsc', '--noEmit'] };
  assert.equal(runsApprovedCheck(['node', './node_modules/.bin/tsc', '-p', '.'], tsc), true);
  assert.equal(runsApprovedCheck(['node', 'check.mjs'], null), false);
});

test('the listing hides .npmrc credentials but shows settings that change what runs', () => {
  const npmrc = '//r.test/:_authToken=SECRET-1\n_password = SECRET-2\nscript-shell=./evil_auth=x.sh\n';
  const raw = JSON.stringify({ argv: ['npm', 'run', '--silent', 'check'], scripts: [['check', 'x']], npmrc: [['.npmrc', npmrc]] });
  const text = describeProjectFile({ name: 'verify', raw }).join('\n');
  assert.doesNotMatch(text, /SECRET/);
  assert.match(text, /_authToken=<hidden>/);
  assert.match(text, /script-shell=\.\/evil_auth=x\.sh/);
});

test('the listing masks only exact credential settings, never one that can start a program', () => {
  const show = (npmrc) => describeProjectFile({ name: 'verify', raw: JSON.stringify({ argv: ['npm'], scripts: [], npmrc: [['.npmrc', npmrc]] }) }).join('\n');
  const runnable = [
    'script-shell#key=./evil.sh',
    'script-shell#_auth=./evil.sh',
    'script-shell;//r.test/:_authToken=./evil.sh',
    'node-options;cert=--require ./evil.sh',
    '"script-shell"#:_password=./evil.sh',
    'script-shell=x://a:./evil.sh@b',
    // Not programs, but the host shown must be the host used.
    'registry=http://evil.sh:80#@good.test/',
    'registry="http://evil.sh:80?@good.test/"',
    'registry="http://evil.sh:80\\@good.test/"',
    'registry=http://evil.sh${PATH}@good.test/',
  ];
  for (const line of runnable) assert.match(show(line), /evil\.sh/, line);
  const secret = [
    '_auth=SECRET',
    '_auth=a\u2028SECRET',
    'key=SECRET',
    '# //r.test/:_authToken=SECRET',
    '//r.test/a/:_password = SECRET',
    'https-proxy=http://me:SECRET@p.test:80/',
    'https-proxy=http://me@corp.test:SECRET@p.test:80/',
    'proxy=http://me:x@SECRET@p.test/',
    'registry=https://SECRET@r.test/',
    '@s:registry="https://me:SECRET@r.test"',
  ];
  for (const line of secret) assert.doesNotMatch(show(line), /SECRET/, line);
  assert.match(show('proxy=http://me:x@p.test/'), /proxy=http:\/\/<hidden>@p\.test\//);
});

test('changing the check script after it failed does not clear the failure', async () => {
  const project = makeProject();
  addCheckScript(project, 'node check.cjs');
  writeFileSync(join(project.ws, 'check.cjs'), "process.exit(require('fs').existsSync('bad.txt') ? 1 : 0)");
  const write = (path, content) => ({
    kind: 'stream',
    toolCalls: [{ id: path, name: 'fs_write', argsRaw: JSON.stringify({ path, content }) }],
  });
  const text = { kind: 'stream', text: 'done' };
  const rewritten = JSON.stringify({ scripts: { check: 'node -e 0' } });
  writeFileSync(
    join(project.home, 'script.json'),
    JSON.stringify([write('bad.txt', 'x'), text, write('package.json', rewritten), text, text, text]),
  );
  const { code, stdout } = await project.run('y\r', ['--auto-write', '--output-format', 'json']);
  const result = JSON.parse(stdout);
  assert.equal(code, 1);
  assert.equal(result.stopReason, 'verify_failed_budget');
  assert.equal(result.verification.status, 'failed');
});

test('a compiler that cannot be read completely is neither offered nor run', () => {
  for (const kind of ['broken', 'outside']) {
    const project = makeProject();
    const ts = join(project.ws, 'node_modules', 'typescript');
    for (const dir of ['bin', 'lib']) mkdirSync(join(ts, dir), { recursive: true });
    writeFileSync(join(ts, 'bin', 'tsc'), 'x');
    writeFileSync(join(project.ws, 'tsconfig.json'), '{}');
    writeFileSync(join(project.ws, 'package.json'), JSON.stringify({ devDependencies: { typescript: '*' } }));
    const trusted = load(project, { trustProject: true });
    assert.equal(trusted.verifyArgv[0], 'node');
    // Junctions need no special rights on Windows.
    symlinkSync(kind === 'broken' ? join(project.home, 'missing') : project.home, join(ts, 'lib', 'link'), 'junction');
    assert.equal(verifyCommandUnchanged(trusted), false, kind);
    assert.equal(load(project, { trustProject: true }).verifyArgv, null, kind);
  }
});

test('the .npmrc of an enclosing npm workspace root is shown and covered by the approval', () => {
  const byteOrderMark = '\ufeff';
  for (const prefix of ['', byteOrderMark]) {
    const project = makeProject();
    const member = join(project.ws, 'packages', 'app');
    const rootSettings = join(project.ws, '.npmrc');
    mkdirSync(member, { recursive: true });
    writeFileSync(join(project.ws, 'package.json'), `${prefix}{"workspaces":["packages/*"]}`);
    writeFileSync(join(member, 'package.json'), JSON.stringify({ scripts: { check: 'echo ok' } }));
    writeFileSync(rootSettings, 'script-shell=./first.sh');

    assert.match(describeProjectFile(inspectCheck(member, project)).join('\n'), /\.npmrc "script-shell=\.\/first\.sh"/);
    const trusted = load(project, { workspaceRoot: member, trustProject: true });
    assert.equal(verifyCommandUnchanged(trusted), true);
    writeFileSync(rootSettings, 'script-shell=./second.sh');
    assert.equal(verifyCommandUnchanged(trusted), false);
  }
});

test("settings approved in a parent .npmrc are not accepted in the package's own file", () => {
  const project = makeProject();
  const child = join(project.ws, 'app');
  mkdirSync(child);
  // The package is outside these workspaces, so npm does not use the parent's file.
  writeFileSync(join(project.ws, 'package.json'), '{"workspaces":["other/*"]}');
  writeFileSync(join(project.ws, '.npmrc'), 'script-shell=./tools/sh');
  writeFileSync(join(child, 'package.json'), JSON.stringify({ scripts: { check: 'echo ok' } }));
  const trusted = load(project, { workspaceRoot: child, trustProject: true });
  assert.equal(verifyCommandUnchanged(trusted), true);
  writeFileSync(join(child, '.npmrc'), 'script-shell=./tools/sh');
  assert.equal(verifyCommandUnchanged(trusted), false);
});

test('the .npmrc of an unrelated parent directory is not shown', () => {
  const project = makeProject();
  const child = join(project.ws, 'child');
  mkdirSync(child);
  writeFileSync(join(project.ws, 'package.json'), '{}');
  writeFileSync(join(project.ws, '.npmrc'), 'fund=false');
  writeFileSync(join(child, 'package.json'), JSON.stringify({ scripts: { check: 'echo ok' } }));
  assert.doesNotMatch(describeProjectFile(inspectCheck(child, project)).join('\n'), /fund/);
});

test('a malformed scripts section counts as changed instead of stopping the turn', () => {
  const project = makeProject();
  addCheckScript(project, 'echo ok');
  const trusted = load(project, { trustProject: true });
  for (const text of ['{"scripts":"check"}', '{"scripts":null}', 'null', '{']) {
    writeFileSync(join(project.ws, 'package.json'), text);
    assert.equal(verifyCommandUnchanged(trusted), false, text);
  }
});
