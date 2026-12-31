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

export function createSkill(def) {
  const name = typeof def?.name === 'string' ? def.name : '';
  if (!name.trim()) throw new Error('Skill name must not be empty.');
  const minRisk = parseRisk(def.minRisk ?? RiskLevel.LOW);
  const maxRisk = parseRisk(def.maxRisk ?? RiskLevel.CRITICAL);
  if (minRisk > maxRisk) throw new Error(`Invalid risk interval for skill ${JSON.stringify(name)}.`);
  return Object.freeze({
    name,
    description: def.description ?? '',
    tools: Object.freeze(toSet(def.tools)),
    // All inflections and synonyms must be listed explicitly; there is no stemming.
    triggers: Object.freeze(toSet(def.triggers)),
    capabilities: Object.freeze(toSet(def.capabilities)),
    tags: Object.freeze(toSet(def.tags)),
    always: def.always === true,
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
    baseline: def.baseline === true,
    minRisk,
    maxRisk,
    // Confirmation must come from trusted orchestrator state, never from the model.
    requiresConfirmation: def.requiresConfirmation === true,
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
      if (valid !== true) throw new PermissionError(`Invalid arguments for tool ${JSON.stringify(call.name)}.`);
    }
  }
}

// JSON policy file -> gateway. Validators cannot be expressed in JSON, so a tool may declare
// `requireStringArgs: ["path"]` (each must be a non-blank string).
export function gatewayFromPolicy(policy) {
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new Error('skill policy must be a JSON object with "skills" and "tools" arrays');
  }
  const skills = (policy.skills ?? []).map((s) => createSkill(s));
  const toolDefs = (policy.tools ?? []).map((t) => {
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
  const taskDefaults = policy.task ?? {};
  return {
    gateway: new ToolGateway(new SkillCatalog(skills), toolDefs),
    taskDefaults: {
      capabilities: taskDefaults.capabilities ?? [],
      metadata: {
        ...(taskDefaults.skills ? { skills: taskDefaults.skills } : {}),
        ...(taskDefaults.skill_tags ? { skill_tags: taskDefaults.skill_tags } : {}),
      },
    },
  };
}
