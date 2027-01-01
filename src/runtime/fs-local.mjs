// D2/S1: FS seam. Path containment is enforced inside the seam, never by callers.
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { sha256Hex } from '../session/canonical.mjs';
import { canonicalize, inScope, scopedPath } from './path-scope.mjs';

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

  // Re-check the grant scope against the live filesystem right before mutating, so a symlink
  // swapped in after the permission decision cannot redirect the write outside the grant.
  _assertInScope(abs, scope, inputPath) {
    if (!scope) return;
    if (!inScope(scopedPath(this.root, abs), scope)) {
      throw new FsError('FS_SCOPE_VIOLATION', `path left its permission grant scope: ${inputPath}`);
    }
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
    // canonicalize existing target or nearest existing ancestor, reject escaping / dangling symlinks
    let probe = candidate;
    for (;;) {
      try {
        const st = lstatSync(probe);
        let real;
        try {
          real = realpathSync(probe);
        } catch (err) {
          // Dangling symlink: lstat succeeds but realpath fails with ENOENT. Never walk to the
          // parent and allow writeFile to follow the link outside the workspace.
          if (err.code === 'ENOENT' && st.isSymbolicLink()) {
            throw new FsError('FS_PATH_ESCAPE', `broken symlink path: ${inputPath}`, { path: probe });
          }
          throw err;
        }
        if (!this._within(real)) {
          throw new FsError('FS_PATH_ESCAPE', `resolved path escapes workspace root: ${inputPath}`, {
            resolved: real,
          });
        }
        if (forWrite && st.isSymbolicLink() && probe === candidate) {
          throw new FsError('FS_PATH_ESCAPE', `refusing to write through symlink: ${inputPath}`, {
            resolved: real,
          });
        }
        return {
          abs: candidate,
          real: forWrite ? candidate : real,
          rel: lexicalRel.split(sep).join('/') || '.',
        };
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

  /** Reject hard links and symlinks before mutating; prefer O_NOFOLLOW on the open. */
  _assertSafeWriteTarget(absPath, inputPath) {
    let st;
    try {
      st = lstatSync(absPath);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw new FsError('FS_STAT_FAILED', err.message);
    }
    if (st.isDirectory()) throw new FsError('FS_IS_DIRECTORY', `cannot write to directory: ${inputPath}`);
    if (st.isSymbolicLink()) {
      throw new FsError('FS_PATH_ESCAPE', `refusing to write through symlink: ${inputPath}`);
    }
    if (st.nlink > 1) {
      throw new FsError(
        'FS_HARD_LINK',
        `refusing to write through hard link (nlink=${st.nlink}): ${inputPath}`,
        { nlink: st.nlink },
      );
    }
    return st;
  }

  // Open first, verify through the fd, only then truncate and write. The fd pins the inode, so a
  // symlink swapped in after the permission check cannot redirect the bytes: either the opened
  // file is the in-scope file at its canonical path, or nothing is written.
  _writeFileNoFollow(absPath, text, { scope, inputPath = absPath } = {}) {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    let fd;
    let created = false;
    try {
      try {
        fd = openSync(absPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o666);
        created = true;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        fd = openSync(absPath, fsConstants.O_WRONLY | noFollow);
      }
    } catch (err) {
      if (err.code === 'ELOOP') {
        throw new FsError('FS_PATH_ESCAPE', `refusing to follow symlink on write: ${absPath}`);
      }
      throw new FsError('FS_WRITE_FAILED', err.message);
    }
    try {
      try {
        this._verifyOpenedTarget(fd, absPath, scope, inputPath);
      } catch (err) {
        if (created) this._discardCreated(fd, absPath);
        throw err;
      }
      ftruncateSync(fd, 0);
      writeSync(fd, text, undefined, 'utf8');
    } catch (err) {
      if (err instanceof FsError) throw err;
      throw new FsError('FS_WRITE_FAILED', err.message);
    } finally {
      closeSync(fd);
    }
  }

  // The opened fd must be the regular, singly-linked file at the path's canonical in-scope location.
  _verifyOpenedTarget(fd, absPath, scope, inputPath) {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new FsError('FS_IS_DIRECTORY', `not a regular file: ${inputPath}`);
    if (opened.nlink > 1) {
      throw new FsError('FS_HARD_LINK', `refusing to write through hard link (nlink=${opened.nlink}): ${inputPath}`, {
        nlink: opened.nlink,
      });
    }
    const { path: real, dangling } = canonicalize(absPath);
    let live;
    try {
      live = dangling ? null : statSync(real);
    } catch {
      live = null;
    }
    if (!live || live.dev !== opened.dev || live.ino !== opened.ino || !this._within(real)) {
      throw new FsError('FS_PATH_ESCAPE', `write target changed during write: ${inputPath}`);
    }
    this._assertInScope(absPath, scope, inputPath);
  }

  // A file this call created at a location that failed verification is removed, but only if the
  // path still names the very inode we created.
  _discardCreated(fd, absPath) {
    try {
      const mine = fstatSync(fd);
      const { path: real } = canonicalize(absPath);
      const there = lstatSync(real);
      if (there.dev === mine.dev && there.ino === mine.ino) unlinkSync(real);
    } catch {
      /* best effort */
    }
  }

  read(inputPath, { signal, maxBytes, startLine, endLine } = {}) {
    this._checkAbort(signal);
    const hasRange = startLine !== undefined || endLine !== undefined;
    if (hasRange) {
      if (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 1)) {
        throw new FsError('FS_INVALID_RANGE', 'startLine must be an integer >= 1');
      }
      if (endLine !== undefined && (!Number.isInteger(endLine) || endLine < 1)) {
        throw new FsError('FS_INVALID_RANGE', 'endLine must be an integer >= 1');
      }
      if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
        throw new FsError('FS_INVALID_RANGE', 'endLine must be >= startLine');
      }
    }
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
    if (!hasRange) {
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

    const from = startLine ?? 1;
    const to = endLine ?? Number.POSITIVE_INFINITY;
    const fd = openSync(info.real, 'r');
    const chunk = Buffer.alloc(65536);
    const decoder = new StringDecoder('utf8');
    const selected = [];
    let selectedBytes = 0;
    let truncated = false;
    let totalLines = 0;
    let carry = '';
    try {
      const pushLine = (lineText) => {
        totalLines++;
        if (totalLines < from || totalLines > to) return;
        if (truncated) return;
        const piece = selected.length === 0 ? lineText : `\n${lineText}`;
        const pieceBytes = Buffer.byteLength(piece, 'utf8');
        if (selectedBytes + pieceBytes > cap) {
          const remaining = Math.max(0, cap - selectedBytes);
          if (remaining > 0) selected.push(Buffer.from(piece, 'utf8').subarray(0, remaining).toString('utf8'));
          selectedBytes = cap;
          truncated = true;
        } else {
          selected.push(piece);
          selectedBytes += pieceBytes;
        }
      };
      for (;;) {
        this._checkAbort(signal);
        const n = readSync(fd, chunk, 0, chunk.length, null);
        if (n === 0) break;
        const text = carry + decoder.write(chunk.subarray(0, n));
        const parts = text.split('\n');
        carry = parts.pop();
        for (const line of parts) pushLine(line.endsWith('\r') ? line.slice(0, -1) : line);
      }
      carry += decoder.end();
      if (carry.length > 0) {
        pushLine(carry.endsWith('\r') ? carry.slice(0, -1) : carry);
      }
    } finally {
      closeSync(fd);
    }
    const content = selected.join('');
    const actualEnd = totalLines === 0 || from > totalLines ? 0 : Math.min(to, totalLines);
    return {
      path: info.rel,
      content,
      bytes: st.size,
      startLine: from,
      endLine: actualEnd,
      totalLines,
      truncated,
    };
  }

  edit(inputPath, { oldText, newText, replaceAll = false, signal, scope } = {}) {
    this._checkAbort(signal);
    if (typeof oldText !== 'string' || oldText.length === 0) {
      throw new FsError('FS_INVALID_EDIT', 'oldText must be a non-empty string');
    }
    if (typeof newText !== 'string') {
      throw new FsError('FS_INVALID_EDIT', 'newText must be a string');
    }
    if (oldText === newText) {
      throw new FsError('FS_EDIT_NOOP', 'newText is identical to oldText');
    }
    const info = this._resolve(inputPath);
    // Edit the lexical path (never through a symlink/hard-link that could alias outside).
    this._assertSafeWriteTarget(info.abs, inputPath);
    let st;
    try {
      st = statSync(info.abs);
    } catch (err) {
      if (err.code === 'ENOENT') throw new FsError('FS_NOT_FOUND', `file not found: ${inputPath}`);
      throw new FsError('FS_STAT_FAILED', err.message);
    }
    if (st.isDirectory()) throw new FsError('FS_IS_DIRECTORY', `cannot edit directory: ${inputPath}`);
    if (st.size > this.maxReadBytes) {
      throw new FsError('FS_TOO_LARGE', `file exceeds maxReadBytes (${this.maxReadBytes}): ${info.rel}`);
    }
    const fd = openSync(info.abs, 'r');
    let current;
    try {
      const buf = Buffer.alloc(st.size);
      const bytesRead = st.size > 0 ? readSync(fd, buf, 0, st.size, 0) : 0;
      current = buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      closeSync(fd);
    }
    let count = 0;
    let idx = current.indexOf(oldText);
    while (idx !== -1) {
      count++;
      idx = current.indexOf(oldText, idx + oldText.length);
    }
    if (count === 0) {
      throw new FsError('FS_EDIT_NOT_FOUND', `oldText not found in ${info.rel}`);
    }
    if (count > 1 && !replaceAll) {
      throw new FsError(
        'FS_EDIT_AMBIGUOUS',
        `oldText matched ${count} times in ${info.rel}; provide more context or set replaceAll: true`,
        { matches: count },
      );
    }
    const updated = replaceAll
      ? current.split(oldText).join(newText)
      : current.slice(0, current.indexOf(oldText)) + newText + current.slice(current.indexOf(oldText) + oldText.length);
    const replacements = replaceAll ? count : 1;
    this._writeFileNoFollow(info.abs, updated, { scope, inputPath });
    const bytes = Buffer.byteLength(updated);
    this.audit({
      type: 'fs/write',
      data: { path: info.rel, bytes, sha256: sha256Hex(updated), edit: true, replacements },
    });
    return { path: info.rel, replacements, bytes };
  }

  grep(pattern, { glob, regex = false, caseSensitive = true, maxMatches = 100, signal } = {}) {
    this._checkAbort(signal);
    if (typeof pattern !== 'string' || pattern.length === 0) {
      throw new FsError('FS_INVALID_PATTERN', 'pattern must be a non-empty string');
    }
    let matcher;
    if (regex) {
      try {
        const re = new RegExp(pattern, caseSensitive ? '' : 'i');
        matcher = (line) => re.test(line);
      } catch (err) {
        throw new FsError('FS_INVALID_PATTERN', `invalid regular expression: ${err.message}`);
      }
    } else {
      const needle = caseSensitive ? pattern : pattern.toLowerCase();
      matcher = (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
    }
    const cap = Math.max(1, Math.min(500, maxMatches));
    // Only the match count is capped: a page limit on files would turn into false "no match".
    const walk = this.globDetailed(glob ?? '**/*', { signal, limit: Number.POSITIVE_INFINITY });
    const matches = [];
    const skipped = [];
    let truncated = false;
    for (const rel of walk.matches) {
      this._checkAbort(signal);
      const info = this._resolve(rel);
      let st;
      try {
        st = statSync(info.real);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0) continue;
      const complete = this._scanLines(info.real, signal, (line, number) => {
        if (!matcher(line)) return true;
        if (matches.length >= cap) {
          truncated = true;
          return false;
        }
        const text = line.length > 500 ? `${line.slice(0, 500)}…` : line;
        matches.push({ path: rel, line: number, text });
        return true;
      });
      if (!complete) skipped.push(rel);
      if (truncated) break;
    }
    return {
      pattern,
      count: matches.length,
      truncated: truncated || walk.truncated,
      matches,
      ...(skipped.length > 0 ? { skipped } : {}),
    };
  }

  // Streams a text file line by line so size alone never hides it. Binary files are
  // ignored. Returns false when a single line exceeds maxReadBytes and the rest of the
  // file is left unsearched. `onLine` returns false to stop early.
  _scanLines(path, signal, onLine) {
    const fd = openSync(path, 'r');
    try {
      const chunk = Buffer.alloc(65536);
      const decoder = new StringDecoder('utf8');
      let carry = '';
      let number = 0;
      let first = true;
      for (;;) {
        this._checkAbort(signal);
        const n = readSync(fd, chunk, 0, chunk.length, null);
        if (n === 0) break;
        if (first && chunk.subarray(0, Math.min(n, 8192)).includes(0)) return true;
        first = false;
        const parts = (carry + decoder.write(chunk.subarray(0, n))).split('\n');
        carry = parts.pop();
        for (const line of parts) {
          if (!onLine(line.endsWith('\r') ? line.slice(0, -1) : line, ++number)) return true;
        }
        if (carry.length > this.maxReadBytes) return false;
      }
      carry += decoder.end();
      if (carry.length > 0) onLine(carry.endsWith('\r') ? carry.slice(0, -1) : carry, ++number);
      return true;
    } finally {
      closeSync(fd);
    }
  }

  write(inputPath, content, { signal, scope } = {}) {
    this._checkAbort(signal);
    const info = this._resolve(inputPath, { forWrite: true });
    const text = typeof content === 'string' ? content : String(content);
    // create parent directories inside root, then re-verify canonical parent containment
    const parent = resolve(info.abs, '..');
    this._assertInScope(info.abs, scope, inputPath); // before mkdir creates anything
    mkdirSync(parent, { recursive: true });
    const realParent = realpathSync(parent);
    if (!this._within(realParent)) {
      throw new FsError('FS_PATH_ESCAPE', `parent directory escapes workspace root: ${inputPath}`);
    }
    this._assertSafeWriteTarget(info.abs, inputPath);
    this._writeFileNoFollow(info.abs, text, { scope, inputPath });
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
    return this.globDetailed(pattern, { signal }).matches;
  }

  // `truncated` lets callers tell "no more files" apart from "stopped looking".
  globDetailed(pattern, { signal, limit = this.maxGlobResults } = {}) {
    this._checkAbort(signal);
    const re = globToRegExp(pattern);
    const matches = [];
    const stack = [this.root];
    let visited = 0;
    while (stack.length > 0 && matches.length <= limit && visited < 50000) {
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
        if (matches.length > limit) break;
      }
    }
    const truncated = matches.length > limit || (visited >= 50000 && stack.length > 0);
    if (matches.length > limit) matches.length = limit;
    matches.sort();
    return { matches, truncated };
  }
}
