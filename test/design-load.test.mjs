import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeTempDir } from './tmp-helper.mjs';
import {
  DesignConfigError,
  loadDesignContext,
  loadIntent,
  loadTokens,
} from '../design/load.mjs';

test('design load: default tokens and intent compile', () => {
  const ctx = loadDesignContext();
  assert.deepEqual(ctx.tokens.spacing, [0, 4, 8, 12, 16, 24, 32, 40, 48, 64]);
  assert.equal(ctx.intent.personality.check, 'spacing-scale');
});

test('design load: intent adjective without check or criticRule fails load', () => {
  assert.throws(
    () => loadIntent({ personality: { value: 'quiet' } }),
    (err) => err instanceof DesignConfigError && err.code === 'INTENT_UNOPERATIONALIZED',
  );
});

test('design load: empty spacing scale fails load', () => {
  assert.throws(
    () => loadTokens({ spacing: [] }),
    (err) => err instanceof DesignConfigError && err.code === 'TOKENS_INVALID',
  );
});

test('design load: bad intent file fails loadDesignContext', () => {
  const dir = makeTempDir('jjh-design-');
  const tokensPath = join(dir, 'tokens.json');
  const intentPath = join(dir, 'intent.json');
  writeFileSync(tokensPath, JSON.stringify({ spacing: [0, 8] }));
  writeFileSync(intentPath, JSON.stringify({ density: { value: 'airy' } }));
  assert.throws(
    () => loadDesignContext({ tokensPath, intentPath }),
    (err) => err instanceof DesignConfigError && err.code === 'INTENT_UNOPERATIONALIZED',
  );
});
