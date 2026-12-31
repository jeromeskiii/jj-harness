// D1: Event-sourced session log. Append-only JSONL is the source of truth.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DERIVE_VERSION, PROMPT_TEMPLATE_VERSION, deriveMessages, payloadFingerprint, validateReplay } from './derive.mjs';
import { deepClone } from './canonical.mjs';

export class SessionLog {
  constructor({ path, header, events, redact = (v) => v, now = () => new Date().toISOString() }) {
    this.path = path;
    this.redact = redact;
    this.now = now;
    this.header = header;
    this._events = events ?? [];
    this._subscribers = new Set();
    this._sealed = false;
  }

  static create({ path, workspaceRoot, model = 'mock', pinned = false, toolsHash, sessionId, parentSessionId, now, redact }) {
    const header = {
      type: 'header',
      version: 1,
      deriveVersion: DERIVE_VERSION,
      promptTemplateVersion: PROMPT_TEMPLATE_VERSION,
      sessionId: sessionId ?? randomUUID(),
      ...(parentSessionId ? { parentSessionId } : {}),
      createdAt: (now ? now() : new Date()).toISOString(),
      workspaceRoot,
      model,
      pinned: Boolean(pinned),
      toolsHash,
    };
    const log = new SessionLog({ path, header, events: [], redact, now: now ?? (() => new Date().toISOString()) });
    if (path) {
      mkdirSync(dirname(path), { recursive: true });
      // Never silently truncate an existing log: a fresh --session over a live or historical session
      // would destroy it. Require a new path, or --resume to continue an existing one.
      if (existsSync(path)) {
        throw Object.assign(
          new Error(`session file already exists: ${path} (use --resume to continue it, or pick a new path)`),
          { code: 'SESSION_EXISTS' },
        );
      }
      writeFileSync(path, JSON.stringify(header) + '\n', 'utf8');
    }
    return log;
  }

  static open({ path, redact = (v) => v, now } = {}) {
    const raw = readFileSync(path, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    const header = JSON.parse(lines[0]);
    if (header.type !== 'header') throw new Error('session log missing header');
    const events = lines.slice(1).map((line) => JSON.parse(line));
    const log = new SessionLog({ path, header, events, redact, now: now ?? (() => new Date().toISOString()) });
    // A sealed log is final: appending after the seal makes the validator reject the whole file.
    log._sealed = events[events.length - 1]?.type === 'session/seal';
    return log;
  }

  get sealed() {
    return this._sealed;
  }

  get events() {
    return this._events;
  }

  // entries includes the header at index 0, as derive functions expect.
  entries() {
    return [this.header, ...this._events];
  }

  get lastSeq() {
    return this._events.length ? this._events[this._events.length - 1].seq : 0;
  }

  append(type, data = {}) {
    if (this._sealed) throw new Error('session log is sealed');
    const seq = this.lastSeq + 1;
    const scrubbed = this.redact(deepClone(data));
    const event = { seq, ts: this.now(), type, data: scrubbed };
    this._events.push(event);
    if (this.path) appendFileSync(this.path, JSON.stringify(event) + '\n', 'utf8');
    for (const fn of this._subscribers) fn(event);
    return event;
  }

  subscribe(fn) {
    this._subscribers.add(fn);
    return () => this._subscribers.delete(fn);
  }

  find(type) {
    return this._events.filter((e) => e.type === type);
  }

  lastOfType(type) {
    for (let i = this._events.length - 1; i >= 0; i--) {
      if (this._events[i].type === type) return this._events[i];
    }
    return undefined;
  }

  seal() {
    if (this._sealed) return this.lastOfType('session/seal');
    const last = this._events[this._events.length - 1];
    if (last && last.type === 'session/seal') {
      this._sealed = true;
      return last;
    }
    const finalDerivedHash = payloadFingerprint(deriveMessages(this.entries()));
    const seq = this.lastSeq + 1;
    const event = { seq, ts: this.now(), type: 'session/seal', data: { finalDerivedHash } };
    this._events.push(event);
    this._sealed = true;
    if (this.path) appendFileSync(this.path, JSON.stringify(event) + '\n', 'utf8');
    for (const fn of this._subscribers) fn(event);
    return event;
  }

  validate(options = {}) {
    return validateReplay(this.entries(), options);
  }
}

// Bounded NDJSON projection for D4: no surface gets a capability the event stream doesn't expose.
export function boundEvent(event, { maxString = 1024, maxArray = 32 } = {}) {
  const bound = (value, depth = 0) => {
    if (typeof value === 'string') {
      return value.length > maxString ? `${value.slice(0, maxString)}…[${value.length} chars]` : value;
    }
    if (Array.isArray(value)) {
      const arr = value.slice(0, maxArray).map((v) => bound(v, depth + 1));
      if (value.length > maxArray) arr.push(`…[${value.length} items]`);
      return arr;
    }
    if (value && typeof value === 'object') {
      if (depth > 5) return '[object]';
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = bound(v, depth + 1);
      return out;
    }
    return value;
  };
  return { ...event, data: bound(event.data) };
}

export { payloadFingerprint };