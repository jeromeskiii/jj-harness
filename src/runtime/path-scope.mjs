// S1: shared path canonicalization for permission grants and the FS seam's write-time scope check.
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

/**
 * Realpath of the nearest existing ancestor plus the not-yet-existing tail.
 * A dangling symlink is reported as `dangling` so callers can fail closed.
 */
export function canonicalize(abs) {
  const tail = [];
  let probe = abs;
  for (;;) {
    try {
      return { path: resolve(realpathSync(probe), ...tail.reverse()), dangling: false };
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
      try {
        if (lstatSync(probe).isSymbolicLink()) return { path: abs, dangling: true };
      } catch {
        /* probe does not exist; keep walking up */
      }
      const parent = dirname(probe);
      if (parent === probe) return { path: abs, dangling: false };
      tail.push(basename(probe));
      probe = parent;
    }
  }
}

/**
 * Resolve `p` against `root` and through symlinks. In-workspace paths become root-relative
 * ('' = root). Escapes and dangling symlinks stay absolute so they never match a relative scope.
 */
export function scopedPath(root, p) {
  const cleaned = String(p ?? '').replace(/\\/g, '/');
  const base = resolve(root);
  let realBase = base;
  try {
    realBase = realpathSync(base);
  } catch {
    /* root missing: fall back to lexical base */
  }
  const { path: canonical, dangling } = canonicalize(resolve(base, cleaned));
  if (dangling) return canonical;
  const rel = relative(realBase, canonical).replace(/\\/g, '/');
  if (rel === '') return '';
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return canonical;
  return rel;
}

/** True when scoped path `p` equals or sits under any scope prefix ('' = whole workspace). */
export function inScope(p, scopes) {
  if (isAbsolute(p)) return false;
  return scopes.some((s) => s === '' || p === s || p.startsWith(`${s}/`));
}
