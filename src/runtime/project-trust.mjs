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

function hashTree(hash, path, label, seen) {
  const real = canonicalPath(path);
  if (seen.has(real)) return;
  seen.add(real);
  if (statSync(path).isDirectory()) {
    for (const name of readdirSync(path).sort()) hashTree(hash, join(path, name), `${label}/${name}`, seen);
  } else if (!/\.(?:d\.[cm]?ts|md|map)$/.test(path)) {
    hash.update(`${label}\0${contentDigest(readFileSync(path))}\0`);
  }
}

/**
 * Digest of every file the project's TypeScript compiler can load, or null when it is absent.
 * `bin/tsc` is only a launcher, and newer versions start a native program from a sibling
 * `@typescript/` package, so hashing the launcher alone would miss a replaced compiler.
 */
export function compilerDigest(workspaceRoot) {
  const hash = createHash('sha256');
  const seen = new Set();
  try {
    const main = realpathSync(join(workspaceRoot, 'node_modules', 'typescript'));
    hashTree(hash, main, 'typescript', seen);
    for (const scope of new Set([join(dirname(main), '@typescript'), join(workspaceRoot, 'node_modules', '@typescript')])) {
      let names = [];
      try {
        names = readdirSync(scope).filter((name) => /^(?:typescript|native)/.test(name)).sort();
      } catch {
        // Only native builds have these packages.
      }
      for (const name of names) hashTree(hash, join(scope, name), `@typescript/${name}`, seen);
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
