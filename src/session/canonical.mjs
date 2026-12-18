// Deterministic JSON + hashing + redaction helpers. Lowest layer, no harness imports.
import { createHash } from 'node:crypto';

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    if (typeof value === 'undefined') return null;
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => canonicalize(v));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (typeof value[key] === 'undefined' || typeof value[key] === 'function') continue;
    out[key] = canonicalize(value[key]);
  }
  return out;
}

export function sha256Hex(text) {
  return createHash('sha256').update(typeof text === 'string' ? text : Buffer.from(text)).digest('hex');
}

export function hashValue(value) {
  return sha256Hex(canonicalJson(value));
}

export function deepClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}
