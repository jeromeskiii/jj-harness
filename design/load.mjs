// Compile design knowledge once. Unoperationalized intent adjectives fail closed.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isRuleId } from './contract.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export class DesignConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DesignConfigError';
    this.code = code;
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new DesignConfigError('DESIGN_CONFIG_UNREADABLE', `failed to read ${path}: ${err.message}`);
  }
}

export function loadTokens(tokens) {
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) {
    throw new DesignConfigError('TOKENS_INVALID', 'tokens must be an object');
  }
  if (!Array.isArray(tokens.spacing) || tokens.spacing.length === 0) {
    throw new DesignConfigError('TOKENS_INVALID', 'tokens.spacing must be a non-empty array');
  }
  for (const step of tokens.spacing) {
    if (!Number.isFinite(step)) {
      throw new DesignConfigError('TOKENS_INVALID', 'tokens.spacing values must be finite numbers');
    }
  }
  return Object.freeze({
    ramps: tokens.ramps ?? {},
    typeScale: tokens.typeScale ?? [],
    spacing: Object.freeze([...tokens.spacing]),
    radii: tokens.radii ?? [],
    durations: tokens.durations ?? [],
  });
}

export function loadIntent(intent) {
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) {
    throw new DesignConfigError('INTENT_INVALID', 'intent must be an object');
  }
  const keys = Object.keys(intent);
  if (keys.length === 0) {
    throw new DesignConfigError('INTENT_INVALID', 'intent must declare at least one key');
  }
  for (const key of keys) {
    const entry = intent[key];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new DesignConfigError('INTENT_UNOPERATIONALIZED', `intent key "${key}" must be an object with check or criticRule`);
    }
    const rules = ['check', 'criticRule'].filter(field => Object.hasOwn(entry, field));
    if (!rules.length || rules.some(field => !isRuleId(entry[field]))) {
      throw new DesignConfigError(
        'INTENT_UNOPERATIONALIZED',
        `intent key "${key}" must reference a known rule via check or criticRule`,
      );
    }
  }
  return Object.freeze({ ...intent });
}

export function loadDesignContext({
  tokensPath = join(HERE, 'tokens.json'),
  intentPath = join(HERE, 'intent.json'),
} = {}) {
  return Object.freeze({
    tokens: loadTokens(readJson(tokensPath)),
    intent: loadIntent(readJson(intentPath)),
  });
}
