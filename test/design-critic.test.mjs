import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CRITIC_CALL_CAP,
  CriticError,
  repairTargets,
  runCritic,
  validateCriticResult,
} from '../design/critic.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const rubric = JSON.parse(readFileSync(join(ROOT, 'design/rubric.json'), 'utf8'));
const pairs = JSON.parse(readFileSync(join(ROOT, 'design/fixtures/critic-pairs.json'), 'utf8')).pairs;

function clientFor(pair) {
  return async (payload) => {
    assert.equal(payload.temperature, 0);
    assert.equal('source' in payload, false);
    return pair.output;
  };
}

test('critic: three worked pairs are schema-checked', async () => {
  assert.equal(pairs.length, 3);
  for (const pair of pairs) {
    const { rubricId, ...pairInput } = pair.input;
    assert.equal(rubricId, rubric.id);
    const input = { ...pairInput, rubric };
    if (pair.invalid) {
      await assert.rejects(
        () => runCritic({ input, client: clientFor(pair), criticModel: 'critic', generatorModel: 'gen' }),
        (err) => err instanceof CriticError && err.code === 'CRITIC_SCHEMA',
      );
    } else {
      const result = await runCritic({
        input,
        client: clientFor(pair),
        criticModel: 'critic',
        generatorModel: 'gen',
      });
      assert.deepEqual(result, validateCriticResult(pair.output));
      assert.deepEqual(repairTargets(result), result.defects);
    }
  }
});

test('critic: source in the payload is rejected', async () => {
  await assert.rejects(
    () =>
      runCritic({
        input: { ...pairs[0].input, rubric, source: '.card { color: red }' },
        client: async () => pairs[0].output,
        criticModel: 'critic',
        generatorModel: 'gen',
      }),
    (err) => err instanceof CriticError && err.code === 'CRITIC_SOURCE_FORBIDDEN',
  );
});

test('critic: call cap is 4', async () => {
  await assert.rejects(
    () =>
      runCritic({
        input: { ...pairs[0].input, rubric },
        client: async () => pairs[0].output,
        callsSoFar: CRITIC_CALL_CAP,
        criticModel: 'critic',
        generatorModel: 'gen',
      }),
    (err) => err instanceof CriticError && err.code === 'CRITIC_CAP',
  );
});

test('critic: same model as generator is rejected', async () => {
  await assert.rejects(
    () =>
      runCritic({
        input: { ...pairs[0].input, rubric },
        client: async () => pairs[0].output,
        criticModel: 'same',
        generatorModel: 'same',
      }),
    (err) => err instanceof CriticError && err.code === 'CRITIC_MODEL',
  );
});
