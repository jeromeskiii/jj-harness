// Project trust: `.jjh/mcp.json`, `.jjh/hooks.json` and the auto-detected check command come with
// the repository but start programs on the host, so each is ignored until the user has approved its
// exact content.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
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
  if (statSync(real).isDirectory()) {
    for (const name of readdirSync(real).sort()) hashTree(hash, join(real, name), `${label}/${name}`, root, seen);
  } else if (!/\.(?:d\.[cm]?ts|md|map)$/.test(real)) {
    hash.update(`${contentDigest(readFileSync(real))}\0`);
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
 * Digest of every file the project's TypeScript compiler can load, or null when it is absent or
 * cannot be read completely. Callers must treat null as "do not run", never as a matching value.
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
