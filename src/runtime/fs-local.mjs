// D2/S1: FS seam. Path containment is enforced inside the seam, never by callers.
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sha256Hex } from '../session/canonical.mjs';

export class FsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'FsError';
    this.code = code;
    this.details = details;
  }
}

const DEFAULT_IGNORES = new Set(['.git', '.jj', '.jjh', 'node_modules', 'target', '.suit']);

function globToRegExp(pattern) {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  out += '$';
  return new RegExp(out);
}

export class LocalFs {
  constructor({ root, audit = () => {}, maxReadBytes = 2 * 1024 * 1024, ignores = DEFAULT_IGNORES, maxGlobResults = 500 } = {}) {
    if (!root) throw new FsError('FS_INVALID_ROOT', 'workspace root required');
    this.rootInput = resolve(root);
    this.root = realpathSync(root);
    this.audit = audit;
    this.maxReadBytes = maxReadBytes;
    this.ignores = ignores instanceof Set ? ignores : new Set(ignores);
    this.maxGlobResults = maxGlobResults;
  }

  _within(realPath) {
    const rel = relative(this.root, realPath);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  }

  _checkAbort(signal) {
    if (signal?.aborted) throw new FsError('FS_ABORTED', 'filesystem operation aborted');
  }

  _resolve(inputPath, { forWrite = false } = {}) {
    if (typeof inputPath !== 'string' || inputPath.length === 0) {
      throw new FsError('FS_INVALID_PATH', 'path must be a non-empty string');
    }
    if (inputPath.includes('\0')) throw new FsError('FS_INVALID_PATH', 'path contains NUL');
    const candidate = isAbsolute(inputPath) ? resolve(inputPath) : resolve(this.root, inputPath);
    const relFrom = (base) => relative(base, candidate);
    const lexRoots = this.rootInput === this.root ? [this.root] : [this.root, this.rootInput];
    const lexicalRel = lexRoots.map(relFrom).find((r) => r === '' || (!r.startsWith('..') && !isAbsolute(r)));
    if (lexicalRel === undefined) {
      throw new FsError('FS_PATH_ESCAPE', `path escapes workspace root: ${inputPath}`);
    }
    // canonicalize existing target or nearest existing ancestor, reject escaping symlinks
    let probe = candidate;
    for (;;) {
      try {
        const st = lstatSync(probe);
        const real = realpathSync(probe);
        if (!this._within(real)) {
          throw new FsError('FS_PATH_ESCAPE', `resolved path escapes workspace root: ${inputPath}`, {
            resolved: real,
          });
        }
        if (!forWrite || st.isFile() || st.isSymbolicLink() || st.isDirectory()) {
          return {
            abs: candidate,
            real: forWrite ? candidate : real,
            rel: lexicalRel.split(sep).join('/') || '.',
          };
        }
        return { abs: candidate, real: forWrite ? candidate : real, rel: lexicalRel.split(sep).join('/') || '.' };
      } catch (err) {
        if (err instanceof FsError) throw err;
        if (err.code !== 'ENOENT') throw new FsError('FS_STAT_FAILED', err.message);
        const parent = resolve(probe, '..');
        if (parent === probe) throw new FsError('FS_PATH_ESCAPE', `cannot resolve ancestor for ${inputPath}`);
        probe = parent;
        // If walking up stops at root itself, root is known-contained.
        if (probe === this.root) {
          return {
            abs: candidate,
            real: forWrite ? candidate : candidate,
            rel: lexicalRel.split(sep).join('/') || '.',
          };
        }
      }
    }
  }

  read(inputPath, { signal, maxBytes } = {}) {
    this._checkAbort(signal);
    const info = this._resolve(inputPath);
    let st;
    try {
      st = statSync(info.real);
    } catch (err) {
      if (err.code === 'ENOENT') throw new FsError('FS_NOT_FOUND', `file not found: ${inputPath}`);
      throw new FsError('FS_STAT_FAILED', err.message);
    }
    if (st.isDirectory()) throw new FsError('FS_IS_DIRECTORY', `path is a directory: ${inputPath}`);
    const cap = maxBytes ?? this.maxReadBytes;
    const fd = openSync(info.real, 'r');
    try {
      const buf = Buffer.alloc(Math.min(cap + 1, Math.max(1, st.size + 1)));
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      let content = buf.subarray(0, bytesRead).toString('utf8');
      let truncated = false;
      if (bytesRead > cap || st.size > cap) {
        truncated = true;
        content = buf.subarray(0, cap).toString('utf8');
      }
      return { path: info.rel, content, bytes: st.size, truncated };
    } finally {
      closeSync(fd);
    }
  }

  write(inputPath, content, { signal } = {}) {
    this._checkAbort(signal);
    const info = this._resolve(inputPath, { forWrite: true });
    const text = typeof content === 'string' ? content : String(content);
    // create parent directories inside root, then re-verify canonical parent containment
    const parent = resolve(info.abs, '..');
    mkdirSync(parent, { recursive: true });
    const realParent = realpathSync(parent);
    if (!this._within(realParent)) {
      throw new FsError('FS_PATH_ESCAPE', `parent directory escapes workspace root: ${inputPath}`);
    }
    try {
      if (statSync(info.abs).isDirectory()) throw new FsError('FS_IS_DIRECTORY', `cannot write to directory: ${inputPath}`);
    } catch (err) {
      if (err instanceof FsError) throw err;
      if (err.code !== 'ENOENT') throw err;
    }
    try {
      writeFileSync(info.abs, text, 'utf8');
    } catch (err) {
      throw new FsError('FS_WRITE_FAILED', err.message);
    }
    const bytes = Buffer.byteLength(text);
    this.audit({
      type: 'fs/write',
      data: { path: info.rel, bytes, sha256: sha256Hex(text) },
    });
    return { path: info.rel, bytes };
  }

  stat(inputPath, { signal } = {}) {
    this._checkAbort(signal);
    const info = this._resolve(inputPath);
    let st;
    try {
      st = statSync(info.real);
    } catch (err) {
      if (err.code === 'ENOENT') throw new FsError('FS_NOT_FOUND', `path not found: ${inputPath}`);
      throw new FsError('FS_STAT_FAILED', err.message);
    }
    return {
      path: info.rel,
      type: st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other',
      size: st.size,
    };
  }

  glob(pattern, { signal } = {}) {
    this._checkAbort(signal);
    const re = globToRegExp(pattern);
    const matches = [];
    const stack = [this.root];
    let visited = 0;
    while (stack.length > 0 && matches.length < this.maxGlobResults && visited < 50000) {
      this._checkAbort(signal);
      const dir = stack.pop();
      let items;
      try {
        items = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      items.sort((a, b) => a.name.localeCompare(b.name));
      for (const item of items) {
        visited++;
        const abs = join(dir, item.name);
        const rel = relative(this.root, abs).split(sep).join('/');
        let isDir = item.isDirectory();
        if (item.isSymbolicLink()) {
          // Do not follow symlink dirs while walking; files are re-checked below.
          try {
            isDir = lstatSync(abs).isDirectory();
          } catch {
            continue;
          }
        }
        if (isDir) {
          if (!this.ignores.has(item.name)) stack.push(abs);
          continue;
        }
        if (!re.test(rel)) continue;
        // S1: re-check glob results, reject escaping symlinks
        try {
          const real = realpathSync(abs);
          if (!this._within(real)) continue;
        } catch {
          continue;
        }
        matches.push(rel);
        if (matches.length >= this.maxGlobResults) break;
      }
    }
    matches.sort();
    return matches;
  }
}
