// Port of skill-engine (Python): deterministic skill routing with a closed tool registry and
// per-call authorization. Skill activation supplies relevant tools; it never authorizes a call.
// Opt-in: the runtime only builds a gateway when a skill policy is supplied.

export const RiskLevel = Object.freeze({ LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 });

export class PermissionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PermissionError';
    this.code = 'SKILL_GATEWAY_DENIED';
  }
}

export function parseRisk(value) {
  if (typeof value === 'number' && Object.values(RiskLevel).includes(value)) return value;
  const level = typeof value === 'string' ? RiskLevel[value.trim().toUpperCase()] : undefined;
  if (level === undefined) throw new Error(`invalid risk level: ${JSON.stringify(value)}`);
  return level;
}

const toSet = (value) => new Set(value ?? []);

// Policy fields are typed: a string where a list belongs would be iterated character by character
// (widening triggers) and a truthy string where a boolean belongs would be read as false (dropping
// a confirmation requirement). Reject those shapes when the policy loads.
function stringList(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`${label} must be an array of strings.`);
  }
  return value;
}

function booleanField(value, label) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`);
  return value;
}

export function createSkill(def) {
  const name = typeof def?.name === 'string' ? def.name : '';
  if (!name.trim()) throw new Error('Skill name must not be empty.');
  const minRisk = parseRisk(def.minRisk ?? RiskLevel.LOW);
  const maxRisk = parseRisk(def.maxRisk ?? RiskLevel.CRITICAL);
  if (minRisk > maxRisk) throw new Error(`Invalid risk interval for skill ${JSON.stringify(name)}.`);
  const tools = stringList(def.tools, `tools for skill ${JSON.stringify(name)}`);
  const triggers = stringList(def.triggers, `triggers for skill ${JSON.stringify(name)}`);
  const capabilities = stringList(def.capabilities, `capabilities for skill ${JSON.stringify(name)}`);
  const tags = stringList(def.tags, `tags for skill ${JSON.stringify(name)}`);
  const always = booleanField(def.always, `always for skill ${JSON.stringify(name)}`);
  return Object.freeze({
    name,
    description: def.description ?? '',
    tools: Object.freeze(toSet(tools)),
    // All inflections and synonyms must be listed explicitly; there is no stemming.
    triggers: Object.freeze(toSet(triggers)),
    capabilities: Object.freeze(toSet(capabilities)),
    tags: Object.freeze(toSet(tags)),
    always,
    minRisk,
    maxRisk,
    promptTemplate: def.promptTemplate ?? '',
  });
}

// Risk is required: there is deliberately no implicit LOW default.
export function createTask({ objective = '', risk, capabilities = [], metadata = {} } = {}) {
  return Object.freeze({
    objective: String(objective ?? ''),
    risk: parseRisk(risk),
    capabilities: toSet(capabilities),
    metadata: metadata ?? {},
  });
}

export function createToolPolicy(def) {
  const name = typeof def?.name === 'string' ? def.name : '';
  if (!name.trim()) throw new Error('Tool name must not be empty.');
  const minRisk = parseRisk(def.minRisk ?? RiskLevel.LOW);
  const maxRisk = parseRisk(def.maxRisk ?? RiskLevel.CRITICAL);
  if (minRisk > maxRisk) throw new Error(`Invalid risk interval for tool ${JSON.stringify(name)}.`);
  const validator = def.argumentValidator ?? null;
  if (validator !== null) {
    if (typeof validator !== 'function') {
      throw new Error(`argumentValidator for tool ${JSON.stringify(name)} must be callable or null.`);
    }
    if (validator.constructor?.name === 'AsyncFunction') {
      throw new Error(`argumentValidator for tool ${JSON.stringify(name)} must be synchronous.`);
    }
  }
  return Object.freeze({
    name,
    // Baseline tools need no skill; every other tool needs exactly one owning skill.
    baseline: booleanField(def.baseline, `baseline for tool ${JSON.stringify(name)}`),
    minRisk,
    maxRisk,
    // Confirmation must come from trusted orchestrator state, never from the model.
    requiresConfirmation: booleanField(
      def.requiresConfirmation,
      `requiresConfirmation for tool ${JSON.stringify(name)}`,
    ),
    argumentValidator: validator,
  });
}

// Unicode-normalized lexical matching: punctuation and underscores separate words, so
// "code review", "code-review" and "code_review" are equivalent.
const TOKEN_RE = /[\p{L}\p{N}\p{M}]+/gu;

export function tokens(text) {
  return String(text).normalize('NFKC').toLowerCase().replace(/_/g, ' ').match(TOKEN_RE) ?? [];
}

function containsPhrase(objective, objectiveSet, phrase) {
  if (phrase.length === 0) return false;
  if (phrase.length === 1) return objectiveSet.has(phrase[0]);
  for (let i = 0; i + phrase.length <= objective.length; i++) {
    if (phrase.every((tok, j) => objective[i + j] === tok)) return true;
  }
  return false;
}

// Accept one name or an iterable of names; ignore malformed values.
function metadataNames(value) {
  if (value == null) return new Set();
  if (typeof value === 'string') return new Set([value]);
  if (typeof value[Symbol.iterator] !== 'function') return new Set();
  return new Set([...value].filter((item) => typeof item === 'string'));
}

const intersects = (a, b) => [...a].some((item) => b.has(item));

export class SkillCatalog {
  #skills = new Map();
  #triggers = new Map();

  constructor(skills = []) {
    for (const skill of skills) this.register(skill);
  }

  register(skill) {
    if (this.#skills.has(skill.name)) throw new Error(`Duplicate skill name: ${JSON.stringify(skill.name)}`);
    const compiled = [];
    const seen = new Set();
    for (const trigger of skill.triggers) {
      const phrase = tokens(trigger);
      const key = phrase.join('\u0000');
      if (phrase.length > 0 && !seen.has(key)) {
        compiled.push(phrase);
        seen.add(key);
      }
    }
    this.#skills.set(skill.name, skill);
    this.#triggers.set(skill.name, compiled);
  }

  get(name) {
    return this.#skills.get(name) ?? null;
  }

  allSkills() {
    return [...this.#skills.values()];
  }

  // Every relevant skill with the reasons it activated. Metadata and capabilities are relevance
  // hints only; they never bypass per-tool authorization.
  activate(task) {
    const objective = tokens(task.objective);
    const objectiveSet = new Set(objective);
    const explicitSkills = metadataNames(task.metadata?.skills);
    const explicitTags = metadataNames(task.metadata?.skill_tags);
    const activations = [];
    for (const name of [...this.#skills.keys()].sort()) {
      const skill = this.#skills.get(name);
      if (!(skill.minRisk <= task.risk && task.risk <= skill.maxRisk)) continue;
      const reasons = new Set();
      if (skill.always) reasons.add('always');
      if (explicitSkills.has(skill.name)) reasons.add('explicit_skill');
      if (intersects(skill.capabilities, task.capabilities)) reasons.add('capability');
      if (intersects(skill.tags, explicitTags)) reasons.add('tag');
      if (this.#triggers.get(name).some((phrase) => containsPhrase(objective, objectiveSet, phrase))) {
        reasons.add('trigger');
      }
      if (reasons.size > 0) activations.push(Object.freeze({ skill, reasons }));
    }
    return activations;
  }

  // Reject forged or stale activations: the skill must be the registered instance.
  activeSkills(activations) {
    const active = [];
    for (const activation of activations) {
      const registered = this.#skills.get(activation?.skill?.name);
      if (registered === undefined || registered !== activation.skill) {
        throw new PermissionError('Activation is not valid for this catalog.');
      }
      active.push(registered);
    }
    return active;
  }

  renderPromptContext(activations) {
    return this.activeSkills(activations)
      .map((skill) => skill.promptTemplate)
      .filter(Boolean)
      .join('\n\n');
  }
}

export class ToolGateway {
  #catalog;
  #policies = new Map();

  // Fails fast if a skill references an unregistered tool, two skills claim one tool, a baseline
  // tool is skill-owned, or a non-baseline tool has no owning skill.
  constructor(catalog, policies) {
    // Snapshot so later registrations cannot change ownership or baseline invariants.
    this.#catalog = new SkillCatalog(catalog.allSkills());
    for (const policy of policies) {
      if (this.#policies.has(policy.name)) {
        throw new Error(`Duplicate tool-policy name: ${JSON.stringify(policy.name)}`);
      }
      this.#policies.set(policy.name, createToolPolicy(policy));
    }
    const owners = new Map();
    for (const skill of this.#catalog.allSkills()) {
      for (const toolName of skill.tools) {
        if (owners.has(toolName)) {
          throw new Error(
            `Tool ${JSON.stringify(toolName)} has multiple owners: ${JSON.stringify(owners.get(toolName))} and ${JSON.stringify(skill.name)}.`,
          );
        }
        owners.set(toolName, skill.name);
      }
    }
    for (const [toolName, owner] of owners) {
      if (!this.#policies.has(toolName)) {
        throw new Error(`Skill ${JSON.stringify(owner)} references unknown tool ${JSON.stringify(toolName)}.`);
      }
      if (this.#policies.get(toolName).baseline) {
        throw new Error(`Baseline tool ${JSON.stringify(toolName)} must not be skill-owned.`);
      }
    }
    for (const [toolName, policy] of this.#policies) {
      if (!policy.baseline && !owners.has(toolName)) {
        throw new Error(`Sensitive tool ${JSON.stringify(toolName)} has no owning skill.`);
      }
    }
  }

  get catalog() {
    return this.#catalog;
  }

  policyNames() {
    return [...this.#policies.keys()];
  }

  // Candidate tools for model exposure. Exposure is not authorization; authorize() must still run.
  // With `task`, only skills that activate for that task in the closed catalog unlock their tools.
  exposedTools(activations, task) {
    const allowed = new Set([...this.#policies.values()].filter((p) => p.baseline).map((p) => p.name));
    let active = this.#catalog.activeSkills(activations);
    if (task !== undefined) {
      const bound = new Set(this.#catalog.activate(task).map((a) => a.skill));
      active = active.filter((skill) => bound.has(skill));
    }
    for (const skill of active) for (const tool of skill.tools) allowed.add(tool);
    return new Set([...allowed].filter((name) => this.#policies.has(name)));
  }

  // Authorize one concrete call immediately before dispatch. Throws PermissionError on denial.
  authorize(call, task, activations) {
    const policy = this.#policies.get(call.name);
    if (policy === undefined) throw new PermissionError(`Unknown tool: ${JSON.stringify(call.name)}`);
    if (!this.exposedTools(activations, task).has(call.name)) {
      throw new PermissionError(`Tool ${JSON.stringify(call.name)} was not unlocked for this task.`);
    }
    if (!(policy.minRisk <= task.risk && task.risk <= policy.maxRisk)) {
      throw new PermissionError(`Task risk does not authorize tool ${JSON.stringify(call.name)}.`);
    }
    if (policy.requiresConfirmation && call.confirmed !== true) {
      throw new PermissionError(`Tool ${JSON.stringify(call.name)} requires trusted user confirmation.`);
    }
    if (policy.argumentValidator !== null) {
      let valid;
      try {
        valid = policy.argumentValidator(call.arguments ?? {});
      } catch {
        throw new PermissionError(`Invalid arguments for tool ${JSON.stringify(call.name)}.`);
      }
      if (valid && typeof valid.then === 'function') {
        // A validator returning a promise is never a valid synchronous `true`; swallow its rejection
        // so the fail-closed denial does not surface as an unhandled rejection.
        Promise.resolve(valid).catch(() => {});
        throw new PermissionError(`Invalid arguments for tool ${JSON.stringify(call.name)}.`);
      }
      if (valid !== true) throw new PermissionError(`Invalid arguments for tool ${JSON.stringify(call.name)}.`);
    }
  }
}

// JSON policy file -> gateway. Validators cannot be expressed in JSON, so a tool may declare
// `requireStringArgs: ["path"]` (each must be a non-blank string).
//
// Unknown keys are rejected: a misspelled key (`requireConfirmation`, `minrisk`,
// `requiredStringArgs`) would otherwise be ignored and its default applied, silently dropping a
// confirmation requirement, a risk floor, or an argument check.
const POLICY_KEYS = ['task', 'skills', 'tools'];
const TASK_KEYS = ['skills', 'skill_tags', 'capabilities'];
// `promptTemplate` is deliberately not accepted: the runtime never renders it into the model
// input, so accepting it would silently drop the guidance it promises.
const SKILL_KEYS = [
  'name',
  'description',
  'tools',
  'triggers',
  'capabilities',
  'tags',
  'always',
  'minRisk',
  'maxRisk',
];
// `argumentValidator` is deliberately not accepted: it cannot be expressed in JSON and the loader
// would silently replace it with null, dropping the check.
const TOOL_KEYS = [
  'name',
  'baseline',
  'minRisk',
  'maxRisk',
  'requiresConfirmation',
  'requireStringArgs',
];

function assertKnownKeys(value, allowed, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`unknown ${label} key: ${JSON.stringify(key)}.`);
  }
}

export function gatewayFromPolicy(policy) {
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new Error('skill policy must be a JSON object with "skills" and "tools" arrays');
  }
  assertKnownKeys(policy, POLICY_KEYS, 'policy');
  if (!Array.isArray(policy.skills ?? [])) throw new Error('skills must be an array.');
  if (!Array.isArray(policy.tools ?? [])) throw new Error('tools must be an array.');
  const taskDefaults = policy.task === undefined ? {} : policy.task;
  if (taskDefaults === null || typeof taskDefaults !== 'object' || Array.isArray(taskDefaults)) {
    throw new Error('task must be a JSON object.');
  }
  assertKnownKeys(taskDefaults, TASK_KEYS, 'task');
  const capabilities = stringList(taskDefaults.capabilities, 'capabilities for the task policy');
  const taskSkills = stringList(taskDefaults.skills, 'skills for the task policy');
  const taskSkillTags = stringList(taskDefaults.skill_tags, 'skill_tags for the task policy');
  const skills = (policy.skills ?? []).map((s) => {
    assertKnownKeys(s, SKILL_KEYS, 'skill');
    return createSkill(s);
  });
  const toolDefs = (policy.tools ?? []).map((t) => {
    assertKnownKeys(t, TOOL_KEYS, 'tool');
    const required = t.requireStringArgs;
    if (required !== undefined && !(Array.isArray(required) && required.every((k) => typeof k === 'string'))) {
      throw new Error(`requireStringArgs for tool ${JSON.stringify(t?.name)} must be an array of strings`);
    }
    return {
      ...t,
      argumentValidator: required
        ? (args) => required.every((key) => typeof args[key] === 'string' && args[key].trim() !== '')
        : null,
    };
  });
  return {
    gateway: new ToolGateway(new SkillCatalog(skills), toolDefs),
    taskDefaults: {
      capabilities,
      metadata: {
        skills: taskSkills,
        skill_tags: taskSkillTags,
      },
    },
  };
}
