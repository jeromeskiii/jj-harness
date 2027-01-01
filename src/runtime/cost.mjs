// Session cost estimation and spend-cap enforcement (parent + subagents + resumed sessions).

export const MODEL_PRICING = {
  // OpenAI
  'gpt-4o-mini': { input: 0.15, cacheRead: 0.075, output: 0.6 },
  'gpt-4o': { input: 2.5, cacheRead: 1.25, output: 10 },
  'gpt-4.1-nano': { input: 0.1, cacheRead: 0.025, output: 0.4 },
  'gpt-4.1-mini': { input: 0.4, cacheRead: 0.1, output: 1.6 },
  'gpt-4.1': { input: 2, cacheRead: 0.5, output: 8 },
  'gpt-5-mini': { input: 0.25, cacheRead: 0.025, output: 2 },
  'gpt-5': { input: 1.25, cacheRead: 0.125, output: 10 },
  'o3-mini': { input: 1.1, cacheRead: 0.55, output: 4.4 },
  'o4-mini': { input: 1.1, cacheRead: 0.275, output: 4.4 },
  o3: { input: 2, cacheRead: 0.5, output: 8 },
  // Anthropic
  'claude-3-5-haiku': { input: 0.8, cacheRead: 0.08, cacheWrite: 1, output: 4 },
  'claude-3-5-sonnet': { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  'claude-3-7-sonnet': { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  'claude-haiku-4': { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 },
  'claude-sonnet-4': { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  'claude-opus-4': { input: 15, cacheRead: 1.5, cacheWrite: 18.75, output: 75 },
  'claude-opus-4-5': { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
  'claude-opus-4-6': { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
  'claude-opus-4-7': { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
  'claude-opus-4-8': { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
  'claude-haiku-5-5': { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 },
  'claude-sonnet-5': { input: 2, cacheRead: 0.2, cacheWrite: 2.5, output: 10 },
  'claude-opus-5': { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
  // DeepSeek / Venice defaults
  'deepseek-chat': { input: 0.27, cacheRead: 0.07, output: 1.1 },
  'deepseek-reasoner': { input: 0.55, cacheRead: 0.14, output: 2.19 },
  'deepseek-v4-flash': { input: 0.138, cacheRead: 0.028, output: 0.275 },
  'deepseek-v4-flash-0731': { input: 0.13, cacheRead: 0.028, output: 0.26 },
  'deepseek-v4-1-flash-1214': { input: 0.15, cacheRead: 0.0075, output: 0.6 },
  'deepseek-v4-1-flash-1214-unrestricted': { input: 0.075, cacheRead: 0.00375, output: 0.3 },
  'deepseek-v4-1-flash-uncensored': { input: 0.165, cacheRead: 0.004125, output: 0.66 },
  'deepseek-v4-1-flash-1017-uncensored': { input: 0.165, cacheRead: 0.004125, output: 0.66 },
  'e2ee-deepseek-v4-1-flash-1017': { input: 0.3, cacheRead: 0.006, output: 1.2 },
  'e2ee-deepseek-v4-1-flash-1017-abliterated': { input: 0.1875, cacheRead: 0.00375, output: 0.75 },
  'qwen3-vl-235b-a22b': { input: 0.21, cacheRead: 0.1, output: 1.9 },
  'e2ee-qwen3-vl-30b-a3b-p': { input: 0.25, output: 0.9 },
  'openai-gpt-4o-mini': { input: 0.15, cacheRead: 0.075, output: 0.6 },
  'openai-gpt-4o': { input: 2.5, cacheRead: 1.25, output: 10 },
  'openai-gpt-oss-120b': { input: 0.07, output: 0.3 },
};

function roundUsd(value) {
  return Math.round(value * 1e9) / 1e9;
}

export function formatUsd(usd) {
  const value = Math.max(0, Number(usd) || 0);
  if (value === 0) return '$0.00';
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 1) {
    const s = value.toFixed(4).replace(/0+$/, '');
    const dec = s.split('.')[1] ?? '';
    return `$${dec.length < 2 ? value.toFixed(2) : s}`;
  }
  return `$${value.toFixed(2)}`;
}

// Validates a custom pricing map: `{ "<model-prefix>": { input: <usd/1M>, output: <usd/1M> } }`.
export function validateModelPricing(value, makeError = (msg) => new Error(msg)) {
  let parsed = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch (err) {
      throw makeError(`modelPricing must be a JSON object: ${err.message}`);
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw makeError('modelPricing must be an object mapping model prefixes to { input, output } USD per 1M tokens');
  }
  const out = {};
  for (const [rawKey, rawRate] of Object.entries(parsed)) {
    const key = String(rawKey ?? '').trim().toLowerCase();
    if (!key) throw makeError('modelPricing keys must be non-empty model prefixes');
    if (!rawRate || typeof rawRate !== 'object' || Array.isArray(rawRate)) {
      throw makeError(`modelPricing["${rawKey}"] must be an object with numeric input and output rates`);
    }
    const input = Number(rawRate.input);
    const output = Number(rawRate.output);
    if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) {
      throw makeError(`modelPricing["${rawKey}"] input and output must be finite non-negative numbers (USD per 1M tokens)`);
    }
    const entry = { input, output };
    if (rawRate.cacheRead !== undefined) {
      const cacheRead = Number(rawRate.cacheRead);
      if (!Number.isFinite(cacheRead) || cacheRead < 0) {
        throw makeError(`modelPricing["${rawKey}"].cacheRead must be a finite non-negative number (USD per 1M tokens)`);
      }
      entry.cacheRead = cacheRead;
    }
    if (rawRate.cacheWrite !== undefined) {
      const cacheWrite = Number(rawRate.cacheWrite);
      if (!Number.isFinite(cacheWrite) || cacheWrite < 0) {
        throw makeError(`modelPricing["${rawKey}"].cacheWrite must be a finite non-negative number (USD per 1M tokens)`);
      }
      entry.cacheWrite = cacheWrite;
    }
    out[key] = entry;
  }
  return out;
}

export function parseMaxCostUsd(raw, makeError = (msg) => new Error(msg)) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'boolean') throw makeError('--max-cost / maxCostUsd must be a positive USD number');
  const trimmed = typeof raw === 'string' ? raw.trim().replace(/^\$/, '') : raw;
  if (trimmed === '') return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) {
    throw makeError(`--max-cost / maxCostUsd must be a finite number > 0 (USD); got "${raw}"`);
  }
  return n;
}

// Longest case-insensitive prefix match against built-in + custom pricing (custom wins on ties).
export function resolveModelPricing(model, customPricing = null) {
  const name = String(model ?? '').trim().toLowerCase();
  if (!name) return null;
  const merged = customPricing ? { ...MODEL_PRICING, ...customPricing } : MODEL_PRICING;
  const key = Object.keys(merged)
    .filter((candidate) => name === candidate || name.startsWith(candidate))
    .sort((a, b) => b.length - a.length)[0];
  if (!key) return null;
  return { key, ...merged[key] };
}

// Returns estimated cost in USD for a priced model, or null when pricing is unknown.
// `input`/`inputTokens` represents total input tokens (including cached portions), matching both
// OpenAI/Venice and Anthropic adapter normalization.
export function estimateCostUsd(model, usage, customPricing = null) {
  if (!usage) return null;
  const price = resolveModelPricing(model, customPricing);
  if (!price) return null;
  const totalInput = Math.max(0, Number(usage.input ?? usage.inputTokens ?? 0) || 0);
  const output = Math.max(0, Number(usage.output ?? usage.outputTokens ?? 0) || 0);
  const rawCacheRead = Math.max(0, Number(usage.cacheRead ?? usage.cacheReadTokens ?? 0) || 0);
  const rawCacheWrite = Math.max(0, Number(usage.cacheWrite ?? usage.cacheWriteTokens ?? 0) || 0);
  const cacheRead = Math.min(rawCacheRead, totalInput);
  const cacheWrite = Math.min(rawCacheWrite, Math.max(0, totalInput - cacheRead));
  const uncachedInput = Math.max(0, totalInput - cacheRead - cacheWrite);
  const cacheReadRate = price.cacheRead ?? price.input;
  const cacheWriteRate = price.cacheWrite ?? price.input;
  return roundUsd(
    (uncachedInput * price.input + cacheRead * cacheReadRate + cacheWrite * cacheWriteRate + output * price.output) /
      1_000_000,
  );
}

// Computes cumulative spend from a session's event stream (including recorded subagent spend).
export function sessionCostSummary(entries, { defaultModel = null, customPricing = null, maxCostUsd = null } = {}) {
  let spentUsd = 0;
  let subagentCostUsd = 0;
  let pricedSteps = 0;
  let unpricedSteps = 0;
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  for (const entry of entries ?? []) {
    if (!entry) continue;
    const d = entry.data ?? {};
    if (entry.type === 'cache/usage') {
      const input = Math.max(0, Number(d.inputTokens ?? 0) || 0);
      const output = Math.max(0, Number(d.outputTokens ?? 0) || 0);
      const cacheRead = Math.max(0, Number(d.cacheReadTokens ?? 0) || 0);
      const cacheWrite = Math.max(0, Number(d.cacheWriteTokens ?? 0) || 0);
      tokens.input += input;
      tokens.output += output;
      tokens.cacheRead += cacheRead;
      tokens.cacheWrite += cacheWrite;
      const stepCost = estimateCostUsd(d.model ?? defaultModel, { input, output, cacheRead, cacheWrite }, customPricing);
      if (stepCost !== null) {
        spentUsd = roundUsd(spentUsd + stepCost);
        pricedSteps++;
      } else {
        unpricedSteps++;
      }
    } else if (entry.type === 'subagent/end') {
      const u = d.usage;
      if (u && typeof u === 'object') {
        tokens.input += Math.max(0, Number(u.input ?? u.inputTokens ?? 0) || 0);
        tokens.output += Math.max(0, Number(u.output ?? u.outputTokens ?? 0) || 0);
        tokens.cacheRead += Math.max(0, Number(u.cacheRead ?? u.cacheReadTokens ?? 0) || 0);
        tokens.cacheWrite += Math.max(0, Number(u.cacheWrite ?? u.cacheWriteTokens ?? 0) || 0);
      }
      if (typeof d.costUsd === 'number' && Number.isFinite(d.costUsd) && d.costUsd > 0) {
        subagentCostUsd = roundUsd(subagentCostUsd + d.costUsd);
        spentUsd = roundUsd(spentUsd + d.costUsd);
      }
    }
  }

  return {
    spentUsd: roundUsd(spentUsd),
    subagentCostUsd: roundUsd(subagentCostUsd),
    maxCostUsd: maxCostUsd ?? null,
    exceeded: maxCostUsd != null && spentUsd >= maxCostUsd - 1e-12,
    pricedSteps,
    unpricedSteps,
    tokens,
  };
}

// Live spend tracker shared by a parent runtime and any parallel subagent workers it spawns.
export function createCostBudget({
  maxCostUsd = null,
  session,
  defaultModel = null,
  customPricing = null,
  parentBudget = null,
  workerId: ownWorkerId = null,
} = {}) {
  const initial = sessionCostSummary(session?.events ?? [], { defaultModel, customPricing, maxCostUsd });
  let spentUsd = initial.spentUsd;
  let subagentCostUsd = initial.subagentCostUsd;
  let pricedSteps = initial.pricedSteps;
  let unpricedSteps = initial.unpricedSteps;
  const tokens = { ...initial.tokens };
  // Worker IDs whose spend was already streamed live into this budget via parentBudget.recordStep.
  const liveCountedWorkers = new Set();
  const listeners = new Set();
  let notifiedExceeded = maxCostUsd != null && spentUsd >= maxCostUsd - 1e-12;

  const isSelfExceeded = () => maxCostUsd != null && spentUsd >= maxCostUsd - 1e-12;

  const notifyIfExceeded = () => {
    if (!notifiedExceeded && (isSelfExceeded() || parentBudget?.exceeded?.())) {
      notifiedExceeded = true;
      const snap = summary();
      for (const fn of [...listeners]) {
        try {
          fn(snap);
        } catch {
          /* listener errors must not break accounting */
        }
      }
    }
  };

  const addUsage = ({ model, input = 0, output = 0, cacheRead = 0, cacheWrite = 0, fromSubagent = false, workerId = ownWorkerId }) => {
    const inp = Math.max(0, Number(input) || 0);
    const out = Math.max(0, Number(output) || 0);
    const cr = Math.max(0, Number(cacheRead) || 0);
    const cw = Math.max(0, Number(cacheWrite) || 0);
    tokens.input += inp;
    tokens.output += out;
    tokens.cacheRead += cr;
    tokens.cacheWrite += cw;
    const stepCost = estimateCostUsd(
      model ?? defaultModel,
      { input: inp, output: out, cacheRead: cr, cacheWrite: cw },
      customPricing,
    );
    if (stepCost !== null) {
      spentUsd = roundUsd(spentUsd + stepCost);
      if (fromSubagent) subagentCostUsd = roundUsd(subagentCostUsd + stepCost);
      pricedSteps++;
    } else {
      unpricedSteps++;
    }
    if (fromSubagent && workerId) liveCountedWorkers.add(workerId);
    if (parentBudget) {
      parentBudget.recordSubagentStep({
        model: model ?? defaultModel,
        input: inp,
        output: out,
        cacheRead: cr,
        cacheWrite: cw,
        workerId,
      });
    }
    notifyIfExceeded();
  };

  const unsubscribe = session?.subscribe?.((event) => {
    if (!event) return;
    const d = event.data ?? {};
    if (event.type === 'cache/usage') {
      addUsage({
        model: d.model ?? defaultModel,
        input: d.inputTokens,
        output: d.outputTokens,
        cacheRead: d.cacheReadTokens,
        cacheWrite: d.cacheWriteTokens,
      });
    } else if (event.type === 'subagent/end') {
      // Live subagents stream per-step spend via recordSubagentStep; skip double-counting them.
      if (d.workerId && liveCountedWorkers.has(d.workerId)) return;
      const u = d.usage;
      if (u && typeof u === 'object') {
        tokens.input += Math.max(0, Number(u.input ?? u.inputTokens ?? 0) || 0);
        tokens.output += Math.max(0, Number(u.output ?? u.outputTokens ?? 0) || 0);
        tokens.cacheRead += Math.max(0, Number(u.cacheRead ?? u.cacheReadTokens ?? 0) || 0);
        tokens.cacheWrite += Math.max(0, Number(u.cacheWrite ?? u.cacheWriteTokens ?? 0) || 0);
      }
      if (typeof d.costUsd === 'number' && Number.isFinite(d.costUsd) && d.costUsd > 0) {
        subagentCostUsd = roundUsd(subagentCostUsd + d.costUsd);
        spentUsd = roundUsd(spentUsd + d.costUsd);
      }
      notifyIfExceeded();
    }
  });

  function exceeded() {
    return isSelfExceeded() || Boolean(parentBudget?.exceeded?.());
  }

  function summary() {
    const effectiveCap = maxCostUsd ?? parentBudget?.maxCostUsd ?? null;
    const effectiveSpent = parentBudget ? parentBudget.summary().spentUsd : spentUsd;
    return {
      spentUsd: roundUsd(spentUsd),
      subagentCostUsd: roundUsd(subagentCostUsd),
      maxCostUsd: effectiveCap,
      exceeded: effectiveCap != null && effectiveSpent >= effectiveCap - 1e-12,
      pricedSteps,
      unpricedSteps,
      tokens: { ...tokens },
    };
  }

  return {
    get maxCostUsd() {
      return maxCostUsd ?? parentBudget?.maxCostUsd ?? null;
    },
    get spentUsd() {
      return parentBudget ? parentBudget.spentUsd : spentUsd;
    },
    get ownSpentUsd() {
      return spentUsd;
    },
    exceeded,
    summary,
    recordSubagentStep(step) {
      addUsage({ ...step, fromSubagent: true });
    },
    markWorkerLive(workerId) {
      if (workerId) liveCountedWorkers.add(workerId);
    },
    onExceeded(fn) {
      listeners.add(fn);
      if (exceeded()) {
        try {
          fn(summary());
        } catch {
          /* ignore */
        }
      }
      return () => listeners.delete(fn);
    },
    close() {
      unsubscribe?.();
      listeners.clear();
    },
  };
}
