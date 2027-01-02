// Project trust: `.jjh/mcp.json`, `.jjh/hooks.json` and the auto-detected check command come with
// the repository but start programs on the host, so each is ignored until the user has approved its
// exact content.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const PROJECT_FILES = Object.freeze(['mcp.json', 'hooks.json']);

export function contentDigest(raw) {
  return createHash('sha256').update(raw).digest('hex');
}

function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// Throws on anything it cannot read, and on links that leave `root`, so a digest is never partial.
function hashTree(hash, path, label, root, seen) {
  const real = realpathSync(path);
  if (!isInsideDir(real, root)) throw new Error(`${label} links outside its package`);
  hash.update(`${label}\0${relative(root, real)}\0`);
  if (seen.has(real)) return;
  seen.add(real);
  const stats = statSync(real);
  if (stats.isDirectory()) {
    for (const name of readdirSync(real).sort()) hashTree(hash, join(real, name), `${label}/${name}`, root, seen);
  } else if (stats.isFile()) {
    // No file type is skipped: a script can be a link to a file with any name.
    hash.update(`${contentDigest(readFileSync(real))}\0`);
  } else {
    throw new Error(`${label} is not a regular file`);
  }
}

function listNativeCompilers(scope) {
  try {
    return readdirSync(scope).filter((name) => /^(?:typescript|native)/.test(name)).sort();
  } catch (err) {
    // Only native builds have these packages.
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

/**
 * Digest of every file in the project's TypeScript compiler, or null when it is absent or cannot
 * be read completely. Callers must treat null as "do not run", never as a matching value.
 * `bin/tsc` is only a launcher, and newer versions start a native program from a sibling
 * `@typescript/` package, so hashing the launcher alone would miss a replaced compiler.
 */
export function compilerDigest(workspaceRoot) {
  const hash = createHash('sha256');
  const seen = new Set();
  try {
    const main = realpathSync(join(workspaceRoot, 'node_modules', 'typescript'));
    hashTree(hash, main, 'typescript', main, seen);
    for (const scope of new Set([join(dirname(main), '@typescript'), join(workspaceRoot, 'node_modules', '@typescript')])) {
      for (const name of listNativeCompilers(scope)) {
        const root = realpathSync(join(scope, name));
        hashTree(hash, root, `@typescript/${name}`, root, seen);
      }
    }
  } catch {
    return null;
  }
  return hash.digest('hex');
}

function readOptional(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function listAncestors(path) {
  const parent = dirname(path);
  return parent === path ? [] : [parent, ...listAncestors(parent)];
}

// A package.json that exists but does not parse counts, because npm accepts more than JSON.parse
// does (a byte order mark, or settings in a comment in index.js).
function mayBeWorkspaceRoot(dir) {
  const path = join(dir, 'package.json');
  if (!existsSync(path)) return false;
  try {
    return Boolean(JSON.parse(readFileSync(path, 'utf8'))?.workspaces);
  } catch {
    return true;
  }
}

/**
 * Every `.npmrc` that npm may use as project settings, as `[name to show, text]`. Inside an npm
 * workspace, npm uses the file of the enclosing root instead of the package's own, so the package's
 * file alone could hide the shell that runs the scripts. Both the given and the real path are
 * followed, because which one npm sees depends on the platform.
 */
export function readNpmSettings(workspaceRoot) {
  const ancestors = [resolve(workspaceRoot), canonicalPath(workspaceRoot)].flatMap(listAncestors);
  const roots = [...new Set(ancestors.map((dir) => canonicalPath(dir)))].filter(mayBeWorkspaceRoot);
  return [['.npmrc', join(workspaceRoot, '.npmrc')], ...roots.map((dir) => [join(dir, '.npmrc'), join(dir, '.npmrc')])]
    .map(([name, path]) => [name, readOptional(path)])
    .filter(([, text]) => text);
}

export function isInsideDir(path, dir) {
  const rel = relative(canonicalPath(dir), canonicalPath(path));
  return !/^\.\.(?:[\\/]|$)/.test(rel) && !isAbsolute(rel);
}

function readStore(storePath) {
  let raw;
  try {
    raw = readFileSync(storePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  const projects = JSON.parse(raw)?.projects;
  return projects && typeof projects === 'object' && !Array.isArray(projects) ? projects : {};
}

/**
 * Read every project file once and decide whether it may be used. Callers must parse the returned
 * `raw` rather than read the path again, so the content that runs is the content that was approved.
 */
export function inspectProjectFiles({ workspaceRoot, storePath = null, trustAll = false, approved = {}, ignore = [], extra = [] }) {
  let remembered = {};
  try {
    if (storePath) remembered = readStore(storePath)[canonicalPath(workspaceRoot)] ?? {};
  } catch {
    // An unreadable store must not grant trust.
  }
  const candidates = [];
  for (const name of PROJECT_FILES) {
    if (ignore.includes(name)) continue;
    const path = join(workspaceRoot, '.jjh', name);
    let raw;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue;
      throw err;
    }
    candidates.push({ name, label: `.jjh/${name}`, path, raw });
  }
  return [...candidates, ...extra].map((item) => {
    const digest = contentDigest(item.raw);
    return {
      ...item,
      digest,
      trusted: trustAll || approved[item.name] === digest || remembered[item.name] === digest,
      changed: typeof remembered[item.name] === 'string' && remembered[item.name] !== digest,
    };
  });
}

export function rememberProjectFiles({ workspaceRoot, storePath, approved }) {
  const projects = readStore(storePath);
  const key = canonicalPath(workspaceRoot);
  projects[key] = { ...projects[key], ...approved };
  mkdirSync(dirname(storePath), { recursive: true });
  // Rename into place so a crash cannot leave a half-written store that drops every approval.
  const tmp = `${storePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ projects }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, storePath);
}
