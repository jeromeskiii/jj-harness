// C3: model fallback chain. Native adaptation of pi's per-request virtual-model routing on
// retry (docs/virtual-models.md: a retry may switch to another physical model): when the
// selected model fails with a model-specific/transient error after its own retry budget, the
// next configured model serves this and all later requests.
import { classifyLlmError, LLM_CODES } from './errors.mjs';

const FALLBACK_CODES = new Set([
  LLM_CODES.RATE_LIMIT,
  LLM_CODES.SERVER,
  LLM_CODES.STREAM_DROP,
  LLM_CODES.INVALID_REQUEST,
]);

// Context overflow is repaired by compaction on the same model; auth and aborts are not model-specific.
export function isFallbackError(err, signal) {
  if (signal?.aborted) return false;
  if (err?.name === 'AbortError') return false;
  const info = classifyLlmError(err);
  if (info.code === LLM_CODES.ABORTED || info.reason === 'aborted') return false;
  if (FALLBACK_CODES.has(info.code)) return true;
  return info.category === 'retryable';
}

export class FallbackLlmAdapter {
  constructor({ targets = [], onFallback = null } = {}) {
    if (!Array.isArray(targets) || targets.length === 0) throw new Error('FallbackLlmAdapter requires at least one target');
    this.targets = targets;
    this.onFallback = onFallback;
    this.index = 0;
    this.kind = 'fallback';
  }

  currentModel() {
    return this.targets[this.index]?.model ?? null;
  }

  _advance(fromIndex, err) {
    const next = fromIndex + 1;
    this.index = next;
    const from = this.targets[fromIndex];
    const to = this.targets[next];
    this.onFallback?.({
      from: from?.model ?? null,
      to: to?.model ?? null,
      index: next,
      code: err?.code ?? 'LLM_UNKNOWN',
      status: err?.status ?? null,
      message: err?.message ?? String(err),
    });
  }

  async *stream(request) {
    let i = this.index;
    for (;;) {
      const target = this.targets[i];
      const events = [];
      try {
        for await (const ev of target.inner.stream({ ...request, model: target.model })) events.push(ev);
        this.index = i;
        for (const ev of events) yield ev;
        return;
      } catch (err) {
        if (i + 1 >= this.targets.length || !isFallbackError(err, request?.signal)) throw err;
        this._advance(i, err);
        i += 1;
      }
    }
  }

  async _call(method, request) {
    let i = this.index;
    for (;;) {
      const target = this.targets[i];
      if (typeof target.inner[method] !== 'function') return undefined;
      try {
        const out = await target.inner[method]({ ...request, model: target.model });
        this.index = i;
        return out;
      } catch (err) {
        if (i + 1 >= this.targets.length || !isFallbackError(err, request?.signal)) throw err;
        this._advance(i, err);
        i += 1;
      }
    }
  }

  summarize(request) {
    return this._call('summarize', request);
  }

  repairToolArgs(request) {
    return this._call('repairToolArgs', request);
  }
}
