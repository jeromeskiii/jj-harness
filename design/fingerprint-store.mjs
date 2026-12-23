// In-memory fingerprint index. Same payload is idempotent; a different payload is a collision.
import { fingerprint, locationKey } from './contract.mjs';

function payloadKey(violation) {
  return [violation.rule, locationKey(violation), violation.value, String(violation.occurrence)].join('\0');
}

export class FingerprintCollisionError extends Error {
  constructor(fingerprintValue, existing, incoming) {
    super(`fingerprint collision for ${fingerprintValue}`);
    this.name = 'FingerprintCollisionError';
    this.code = 'FINGERPRINT_COLLISION';
    this.fingerprint = fingerprintValue;
    this.existing = existing;
    this.incoming = incoming;
  }
}

export class FingerprintStore {
  constructor() {
    this._byFingerprint = new Map();
  }

  add(violation) {
    const fp = violation.fingerprint ?? fingerprint(violation);
    const incoming = { ...violation, fingerprint: fp };
    const existing = this._byFingerprint.get(fp);
    if (!existing) {
      this._byFingerprint.set(fp, incoming);
      return incoming;
    }
    if (payloadKey(existing) !== payloadKey(incoming)) {
      throw new FingerprintCollisionError(fp, existing, incoming);
    }
    return existing;
  }

  get(fp) {
    return this._byFingerprint.get(fp);
  }

  get size() {
    return this._byFingerprint.size;
  }

  values() {
    return [...this._byFingerprint.values()];
  }
}

export function loadModes(modes) {
  if (!modes || typeof modes !== 'object' || Array.isArray(modes)) {
    throw new Error('modes must be an object');
  }
  for (const [rule, mode] of Object.entries(modes)) {
    if (mode !== 'report' && mode !== 'enforce') {
      throw new Error(`mode for ${rule} must be report or enforce`);
    }
  }
  return Object.freeze({ ...modes });
}

export function severityFor(rule, modes, blockingSeverity = 'blocking') {
  return modes[rule] === 'enforce' ? blockingSeverity : 'advisory';
}
