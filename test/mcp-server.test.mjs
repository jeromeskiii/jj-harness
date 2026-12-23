// Local read-only MCP integration contract (TDD RED phase).
//
// Target: src/jjh-adapter.ts compiled by mcp-server/tsconfig.jjh.json to
// mcp-server/dist/jjh-adapter.js — a STDIO MCP server named "jj-harness-explorer"
// that resolves the project root from its own module URL (never process.cwd()),
// imports no harness runtime, executes no tools/processes, and exposes exactly:
//   read_source_file, search_source, list_directory,
//   list_tools, get_tool_source, get_repository_document
//
// These tests drive the REAL MCP Client + StdioClientTransport against the
// compiled adapter spawned with an absolute path and a cwd OUTSIDE the repo.
// Until the adapter exists/builds, every test fails on the precondition gate
// (expected RED). Fix test-code errors freely; assertions define the contract.
//
// Success result shape: { content: [{ type: 'text', text: <JSON payload> }] }.
// Tool errors: result.isError === true, or a protocol rejection mentioning the failure.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const mcpDir = join(repoRoot, 'mcp-server');
const ADAPTER_PATH = join(mcpDir, 'dist', 'jjh-adapter.js');
const BUILD_HINT = 'cd mcp-server && npm install && npx tsc -p tsconfig.jjh.json';

const PARENT_VERSION = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version;

const EXPECTED_TOOLS = [
  'read_source_file',
  'search_source',
  'list_directory',
  'list_tools',
  'get_tool_source',
  'get_repository_document',
];

// Ground truth for built-in discovery: the real declarations, imported straight
// from the harness source (pure module — no runtime wiring, nothing executed).
const { createBuiltinTools } = await import('../src/tools/builtin.mjs');
const BUILTIN_TOOLS = createBuiltinTools();

// --- Filesystem-unchanged guards (snapshotted before any test runs) -------------------------

const GUARDED_FILES = [
  'README.md',
  'package.json',
  'package-lock.json',
  'src/tools/builtin.mjs',
  'src/tools/registry.mjs',
  'src/cli/main.mjs',
  'docs/jjh-mcp-integration.md',
  'mcp-server/package.json',
  'mcp-server/package-lock.json',
  'mcp-server/tsconfig.json',
  'mcp-server/src/server.ts',
  'mcp-server/src/index.ts',
  'mcp-server/src/http.ts',
];

function hashFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function hashTree(root) {
  const out = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out[p] = hashFile(p);
    }
  };
  walk(root);
  return out;
}

const REPO_HASHES_BEFORE = Object.fromEntries(
  GUARDED_FILES.filter((rel) => existsSync(join(repoRoot, rel))).map((rel) => [rel, hashFile(join(repoRoot, rel))]),
);
const JJH_BEFORE = existsSync(join(repoRoot, '.jjh')) ? readdirSync(join(repoRoot, '.jjh')).sort() : [];

// --- Offline fixtures (created under target .jjh; gitignored, cleaned in after()) ------------

let fixtures = null;
let fixtureHashes = null;
let fixRoot = null;
let outsideRoot = null;

async function ensureFixtures() {
  if (!fixtures) {
    fixRoot = mkdtempSync(join(repoRoot, '.mcp-it-'));
    outsideRoot = mkdtempSync(join(tmpdir(), 'jjh-mcp-outside-'));
    const outsideFile = join(outsideRoot, 'outside.txt');
    writeFileSync(outsideFile, 'outside-root-secret\n', 'utf8');
    const escapeLink = join(fixRoot, 'escape-link');
    symlinkSync(outsideFile, escapeLink);
    writeFileSync(join(fixRoot, 'note.md'), '# fixture note\n', 'utf8');
    fixtureHashes = { ...hashTree(fixRoot), ...hashTree(outsideRoot) };
    fixtures = { dir: fixRoot, escapeLink, outsideFile };
  }
  return fixtures;
}

after(() => {
  for (const dir of [fixRoot, outsideRoot]) {
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

// --- SDK resolution (dependencies may be installed later; check availability) -----------------

const requireFromMcp = createRequire(join(mcpDir, 'package.json'));

async function importSdkModule(subpath) {
  // 1) Bare specifier resolvable from this test file (e.g. hoisted install).
  try {
    return await import(`@modelcontextprotocol/sdk/${subpath}`);
  } catch {
    /* fall through */
  }
  // 2) Resolve through the mcp-server package context (its own node_modules).
  try {
    const resolved = requireFromMcp.resolve(`@modelcontextprotocol/sdk/${subpath}`);
    return await import(pathToFileURL(resolved).href);
  } catch {
    /* fall through */
  }
  // 3) Direct ESM layout inside mcp-server/node_modules.
  const direct = join(mcpDir, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', subpath);
  if (existsSync(direct)) return import(pathToFileURL(direct).href);
  return null;
}

let envPromise = null;
function loadEnv() {
  if (!envPromise) {
    envPromise = (async () => {
      if (!existsSync(ADAPTER_PATH)) {
        throw new Error(
          `compiled adapter missing: ${ADAPTER_PATH}\n` +
            `Build it first: ${BUILD_HINT} (expected RED until src/jjh-adapter.ts exists and is compiled).`,
        );
      }
      const clientMod = await importSdkModule('client/index.js');
      const stdioMod = await importSdkModule('client/stdio.js');
      if (!clientMod || !stdioMod) {
        throw new Error(
          'MCP SDK not resolvable: run `npm install` inside mcp-server/ (dependency @modelcontextprotocol/sdk).',
        );
      }
      return { Client: clientMod.Client, StdioClientTransport: stdioMod.StdioClientTransport };
    })();
  }
  return envPromise;
}

// --- Real client connection (spawned node + absolute compiled file, cwd outside repo) ---------

async function connectClient() {
  const { Client, StdioClientTransport } = await loadEnv();
  const stderrLines = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ADAPTER_PATH],
    cwd: tmpdir(), // outside the repo: proves the adapter resolves its root from the module URL
    stderr: 'pipe',
    env: { ...process.env },
  });
  transport.stderr?.on('data', (chunk) => stderrLines.push(chunk.toString()));
  const client = new Client({ name: 'jjh-mcp-integration-test', version: '0.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
  } catch (err) {
    const tail = stderrLines
      .join('')
      .trim()
      .split('\n')
      .slice(-3)
      .join(' | ');
    throw new Error(`MCP initialize failed: ${err?.message ?? err}${tail ? `; adapter stderr: ${tail}` : ''}`);
  }
  return client;
}

// --- Result helpers ---------------------------------------------------------------------------

function parseToolJson(result, label) {
  assert.ok(result, `${label}: no result returned`);
  assert.notEqual(result.isError, true, `${label}: expected success, got isError`);
  const text = result.content?.find((c) => c.type === 'text')?.text;
  assert.equal(typeof text, 'string', `${label}: no text content`);
  return JSON.parse(text);
}

function docText(result) {
  const text = result.content?.find((c) => c.type === 'text')?.text ?? '';
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.content === 'string') return parsed.content;
    if (parsed && typeof parsed.text === 'string') return parsed.text;
  } catch {
    /* plain text content is acceptable */
  }
  return text;
}

function entryNames(payload) {
  assert.ok(Array.isArray(payload.entries), 'list_directory must return an entries array');
  return payload.entries.map((e) => (typeof e === 'string' ? e : e.name));
}

async function expectToolError(client, name, args, label) {
  let rejected = null;
  let result = null;
  try {
    result = await client.callTool({ name, arguments: args });
  } catch (err) {
    rejected = err;
  }
  if (rejected) {
    assert.match(
      String(rejected?.message ?? rejected),
      /unknown|invalid|not\s*found|error|refus/i,
      `${label}: rejection should mention the failure`,
    );
    return;
  }
  assert.equal(
    result?.isError,
    true,
    `${label}: expected an error result, got success: ${JSON.stringify(result).slice(0, 200)}`,
  );
}

// --- Tests ------------------------------------------------------------------------------------

test('initialization over stdio exposes exactly the six read-only exploration tools', async () => {
  const client = await connectClient();
  try {
    const info = client.getServerVersion();
    assert.ok(info, 'server did not report identity');
    assert.equal(info.name, 'jj-harness-explorer');
    assert.equal(info.version, PARENT_VERSION, `version must track the parent package.json (${PARENT_VERSION})`);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...EXPECTED_TOOLS].sort(), 'exactly six exploration tools are allowed');
    for (const t of listed.tools) {
      assert.ok(t.inputSchema && typeof t.inputSchema === 'object', `${t.name}: missing inputSchema`);
      assert.equal(typeof t.description, 'string');
      assert.ok(t.description.length > 0, `${t.name}: description required`);
    }
  } finally {
    await client.close();
  }
});

test('list_tools reports the actual built-in declarations with accurate tiers and mutating flags', async () => {
  const client = await connectClient();
  try {
    const payload = parseToolJson(
      await client.callTool({ name: 'list_tools', arguments: {} }),
      'list_tools',
    );
    assert.ok(Array.isArray(payload.tools), 'list_tools payload must contain a tools array');
    const reported = new Map(payload.tools.map((t) => [t.name, t]));
    const expected = new Map(BUILTIN_TOOLS.map((t) => [t.name, t]));
    assert.deepEqual(
      [...reported.keys()].sort(),
      [...expected.keys()].sort(),
      'list_tools must expose exactly the actual built-in tools from src/tools/builtin.mjs',
    );

    for (const [name, src] of expected) {
      const got = reported.get(name);
      assert.equal(got.tier, src.tier, `${name}: tier must reflect the source declaration`);
      assert.equal(
        Boolean(got.mutates),
        Boolean(src.mutates),
        `${name}: mutating flag must reflect the source declaration`,
      );
      assert.equal(typeof got.description, 'string');
      assert.ok(got.description.length > 0, `${name}: description required`);
      assert.deepEqual(
        got.parameters,
        JSON.parse(JSON.stringify(src.parameters)),
        `${name}: parameters must match the actual schema`,
      );
      for (const forbidden of ['executed', 'stdout', 'exitCode', 'output']) {
        assert.ok(!(forbidden in got), `${name}: declarations must not claim execution (${forbidden})`);
      }
    }

    // Design spot-checks: fs_read / jj_status are read-only; fs_write / jj_describe mutate.
    assert.equal(reported.get('fs_read').tier, 'readonly');
    assert.equal(reported.get('jj_status').tier, 'readonly');
    assert.equal(Boolean(reported.get('fs_write').mutates), true);
    assert.equal(Boolean(reported.get('jj_describe').mutates), true);
  } finally {
    await client.close();
  }
});

test('get_tool_source returns the declaration and implementation source of a built-in', async () => {
  const client = await connectClient();
  try {
    const result = await client.callTool({ name: 'get_tool_source', arguments: { tool: 'fs_read' } });
    assert.notEqual(result.isError, true, 'known built-in should succeed');
    const text = result.content.find((c) => c.type === 'text')?.text ?? '';
    assert.match(text, /fs_read/, 'must identify the requested tool');
    assert.match(text, /ctx\.fs\.read/, 'must include the actual execute implementation from src/tools/builtin.mjs');
    assert.match(text, /tier/, 'must include the tier declaration');

    await expectToolError(client, 'get_tool_source', { tool: 'no_such_tool' }, 'get_tool_source with unknown built-in');
  } finally {
    await client.close();
  }
});

test('read_source_file returns exact inclusive line ranges and full content', async () => {
  const rel = 'src/tools/registry.mjs';
  const actual = readFileSync(join(repoRoot, rel), 'utf8');
  const actualLines = actual.split('\n');
  const client = await connectClient();
  try {
    const ranged = parseToolJson(
      await client.callTool({ name: 'read_source_file', arguments: { path: rel, startLine: 1, endLine: 2 } }),
      'read_source_file range',
    );
    assert.equal(typeof ranged.content, 'string', 'read_source_file must return content');
    const gotLines = ranged.content.split('\n');
    if (gotLines.length === 3 && gotLines[2] === '') gotLines.pop(); // tolerate one trailing newline
    assert.ok(gotLines.length >= 2, 'a requested inclusive range must not be truncated');
    assert.deepEqual(gotLines.slice(0, 2), actualLines.slice(0, 2), 'returned lines must equal the actual file lines 1-2');

    const full = parseToolJson(
      await client.callTool({ name: 'read_source_file', arguments: { path: rel } }),
      'read_source_file full',
    );
    assert.equal(full.content, actual, 'full read must equal the file content exactly');
  } finally {
    await client.close();
  }
});

test('reads outside the project root are refused (absolute, parent escape, symlink)', async () => {
  const client = await connectClient();
  try {
    const fix = await ensureFixtures();
    const cases = [
      { label: 'absolute path outside root', path: '/etc/passwd' },
      { label: 'parent-directory escape', path: '../package.json' },
      { label: 'symlink escaping the root', path: relative(repoRoot, fix.escapeLink) },
    ];
    for (const c of cases) {
      await expectToolError(client, 'read_source_file', { path: c.path }, c.label);
    }
  } finally {
    await client.close();
  }
});

test('search_source bounds output and reports truncation (literal and regex)', async () => {
  const client = await connectClient();
  try {
    for (const regex of [false, true]) {
      const label = regex ? 'regex' : 'literal';
      const payload = parseToolJson(
        await client.callTool({ name: 'search_source', arguments: { pattern: 'import', regex, maxMatches: 2 } }),
        `search_source ${label}`,
      );
      assert.ok(Array.isArray(payload.matches), `${label}: matches array required`);
      assert.ok(payload.matches.length >= 1, `${label}: 'import' occurs many times in src; expected matches`);
      assert.ok(payload.matches.length <= 2, `${label}: matches must respect maxMatches`);
      assert.equal(payload.truncated, true, `${label}: results beyond the cap must be reported as truncated`);
      for (const m of payload.matches) {
        assert.equal(typeof m.path, 'string', `${label}: each match must carry its path`);
        assert.ok(Number.isInteger(m.line) && m.line >= 1, `${label}: each match must carry a 1-based line number`);
      }
    }

    const empty = parseToolJson(
      await client.callTool({ name: 'search_source', arguments: { pattern: 'zzz-no-such-token-7331' } }),
      'search_source empty',
    );
    assert.deepEqual(empty.matches, [], 'no matches expected for an absent token');
    assert.equal(empty.truncated, false);
  } finally {
    await client.close();
  }
});

test('list_directory lists real source dirs and hides dist/node_modules', async () => {
  const client = await connectClient();
  try {
    const cli = parseToolJson(
      await client.callTool({ name: 'list_directory', arguments: { path: 'src/cli' } }),
      'list_directory src/cli',
    );
    assert.ok(entryNames(cli).includes('main.mjs'), 'src/cli contains main.mjs');

    const root = parseToolJson(
      await client.callTool({ name: 'list_directory', arguments: { path: '.' } }),
      'list_directory root',
    );
    const rootNames = entryNames(root);
    assert.ok(rootNames.includes('src'), 'root listing should include src');
    assert.ok(!rootNames.includes('dist'), 'dist must be hidden');
    assert.ok(!rootNames.includes('node_modules'), 'node_modules must be hidden');

    const fix = await ensureFixtures();
    const fixListing = parseToolJson(
      await client.callTool({ name: 'list_directory', arguments: { path: relative(repoRoot, fix.dir) } }),
      'list_directory fixture',
    );
    assert.ok(entryNames(fixListing).includes('escape-link'), 'symlinks are inspected, not followed out of the root');
  } finally {
    await client.close();
  }
});

test('get_repository_document reads explicit Markdown/JSON and refuses other files', async () => {
  const client = await connectClient();
  try {
    const md = await client.callTool({ name: 'get_repository_document', arguments: { path: 'README.md' } });
    assert.notEqual(md.isError, true, 'README.md is an explicit Markdown document');
    assert.equal(docText(md), readFileSync(join(repoRoot, 'README.md'), 'utf8'), 'Markdown document content must be returned verbatim');

    const pkg = await client.callTool({ name: 'get_repository_document', arguments: { path: 'package.json' } });
    assert.notEqual(pkg.isError, true, 'package.json is an explicit JSON document');
    const parsed = JSON.parse(docText(pkg));
    assert.equal(parsed.name, 'jj-harness', 'JSON document must parse as the actual package manifest');

    await expectToolError(
      client,
      'get_repository_document',
      { path: 'src/tools/registry.mjs' },
      'non-Markdown/JSON document refusal',
    );
  } finally {
    await client.close();
  }
});

test('invalid arguments and unknown tools produce tool errors', async () => {
  const client = await connectClient();
  try {
    const cases = [
      { label: 'missing required argument', name: 'read_source_file', args: {} },
      { label: 'wrong argument type', name: 'read_source_file', args: { path: 42 } },
      { label: 'missing search pattern', name: 'search_source', args: {} },
      { label: 'unknown tool name', name: 'definitely_not_a_tool', args: {} },
      { label: 'hidden dependency directory', name: 'list_directory', args: { path: 'node_modules' } },
      { label: 'unbounded regex', name: 'search_source', args: { pattern: '(a+)+', regex: true } },
    ];
    for (const c of cases) {
      await expectToolError(client, c.name, c.args, c.label);
    }
  } finally {
    await client.close();
  }
});

test('upstream explorer refuses sibling and symlink escapes', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'jjh-explorer-boundary-'));
  const source = join(sandbox, 'src');
  const sibling = join(sandbox, 'src-other');
  mkdirSync(source);
  mkdirSync(sibling);
  writeFileSync(join(sibling, 'outside.txt'), 'outside');
  symlinkSync(join(sibling, 'outside.txt'), join(source, 'escape'));
  const { Client, StdioClientTransport } = await loadEnv();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(mcpDir, 'node_modules/tsx/dist/cli.mjs'), join(mcpDir, 'src/index.ts')],
    env: { ...process.env, CLAUDE_CODE_SRC_ROOT: source },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'boundary-test', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    await expectToolError(client, 'read_source_file', { path: '../src-other/outside.txt' }, 'sibling path');
    await expectToolError(client, 'read_source_file', { path: 'escape' }, 'symlink path');
  } finally {
    await client.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('tool calls leave the filesystem unchanged', () => {
  for (const [rel, before] of Object.entries(REPO_HASHES_BEFORE)) {
    assert.equal(hashFile(join(repoRoot, rel)), before, `${rel} must be unchanged by the tools`);
  }
  const jjhNow = existsSync(join(repoRoot, '.jjh'))
    ? readdirSync(join(repoRoot, '.jjh')).filter((n) => !n.startsWith('mcp-it-')).sort()
    : [];
  assert.deepEqual(jjhNow, JJH_BEFORE, 'no new runtime artifacts under .jjh');

  if (fixtureHashes && fixRoot && existsSync(fixRoot)) {
    assert.deepEqual(hashTree(fixRoot), Object.fromEntries(Object.entries(fixtureHashes).filter(([p]) => p.startsWith(fixRoot))), 'fixture tree unchanged');
    assert.deepEqual(hashTree(outsideRoot), Object.fromEntries(Object.entries(fixtureHashes).filter(([p]) => p.startsWith(outsideRoot))), 'outside-root target unchanged');
  }
});
