// Isolated critic: no source, schema-validated, max 5 defects, 4 calls per task.
import { isRuleId } from './contract.mjs';

export const CRITIC_CALL_CAP = 4;
export const CRITIC_DEFECT_CAP = 5;
export const CRITIC_TEMPERATURE = 0;

const ALLOWED_INPUT = new Set(['intent', 'skeleton', 'frames', 'report', 'rubric', 'attemptDigest']);
const DEFECT_KEYS = new Set(['rank', 'severity', 'region', 'rule']);

export class CriticError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CriticError';
    this.code = code;
  }
}

export function assertCriticInput(input) {
  if (!input || typeof input !== 'object') {
    throw new CriticError('CRITIC_INPUT', 'critic input must be an object');
  }
  if ('source' in input || 'files' in input) {
    throw new CriticError('CRITIC_SOURCE_FORBIDDEN', 'critic must not receive source');
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_INPUT.has(key)) {
      throw new CriticError('CRITIC_INPUT', `unexpected critic input key: ${key}`);
    }
  }
  for (const required of ['intent', 'skeleton', 'frames', 'report', 'rubric']) {
    if (!(required in input)) {
      throw new CriticError('CRITIC_INPUT', `critic input missing ${required}`);
    }
  }
}

export function validateCriticResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new CriticError('CRITIC_SCHEMA', 'critic result must be an object');
  }
  if ('prose' in result || 'text' in result || 'message' in result) {
    throw new CriticError('CRITIC_SCHEMA', 'critic result must not include prose');
  }
  if (!Array.isArray(result.defects)) {
    throw new CriticError('CRITIC_SCHEMA', 'critic defects must be an array');
  }
  if (result.defects.length > CRITIC_DEFECT_CAP) {
    throw new CriticError('CRITIC_SCHEMA', `critic returned more than ${CRITIC_DEFECT_CAP} defects`);
  }
  if (!Number.isFinite(result.rubricScore) || result.rubricScore < 0 || result.rubricScore > 1) {
    throw new CriticError('CRITIC_SCHEMA', 'rubricScore must be a number from 0 to 1');
  }
  result.defects.forEach((defect, index) => {
    if (!defect || typeof defect !== 'object') {
      throw new CriticError('CRITIC_SCHEMA', `defect ${index} must be an object`);
    }
    for (const key of Object.keys(defect)) {
      if (!DEFECT_KEYS.has(key)) {
        throw new CriticError('CRITIC_SCHEMA', `defect ${index} has unexpected key ${key}`);
      }
    }
    if (defect.rank !== index + 1) {
      throw new CriticError('CRITIC_SCHEMA', 'defects must be ranked from 1');
    }
    if (defect.severity !== 'blocking' && defect.severity !== 'advisory') {
      throw new CriticError('CRITIC_SCHEMA', `defect ${index} has invalid severity`);
    }
    if (!isRuleId(defect.rule)) {
      throw new CriticError('CRITIC_SCHEMA', `defect ${index} has invalid rule`);
    }
    const region = defect.region;
    if (!region || Array.isArray(region) ||
        typeof region.route !== 'string' || !region.route.trim() ||
        typeof region.selector !== 'string' || !region.selector.trim() ||
        !Number.isInteger(region.viewport) || region.viewport <= 0) {
      throw new CriticError('CRITIC_SCHEMA', `defect ${index} missing region`);
    }
  });
  return {
    defects: result.defects,
    rubricScore: result.rubricScore,
  };
}

export async function runCritic({
  input,
  client,
  callsSoFar = 0,
  generatorModel,
  criticModel,
} = {}) {
  if (callsSoFar >= CRITIC_CALL_CAP) {
    throw new CriticError('CRITIC_CAP', `critic call cap ${CRITIC_CALL_CAP} reached`);
  }
  const model = criticModel ?? 'critic';
  if (generatorModel && generatorModel === model) {
    throw new CriticError('CRITIC_MODEL', 'critic model must differ from the generator');
  }
  assertCriticInput(input);
  if (typeof client !== 'function') {
    throw new CriticError('CRITIC_CLIENT', 'critic client missing');
  }
  const raw = await client({
    ...input,
    temperature: CRITIC_TEMPERATURE,
    model,
  });
  return validateCriticResult(raw);
}

export function repairTargets(result) {
  return validateCriticResult(result).defects;
}
