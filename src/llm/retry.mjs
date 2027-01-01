// E1: RetryingLlmAdapter — retry lives in the LLM seam. The loop sees a result or typed error.
import { classifyLlmError, LLM_CODES, LlmError } from './errors.mjs';

export function computeBackoff({ attempt, baseDelayMs, maxDelayMs, random }) {
  const raw = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  // Jittered backoff, 50%..100% of the exponential step.
  return Math.max(0, Math.round(raw * (0.5 + random() * 0.5)));
}

function sleepWithSignal(sleep, ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (sleep) {
      clearTimeout(timer);
      Promise.resolve(sleep(ms, signal)).then(() => {
        if (done) return;
        done = true;
        signal?.removeEventListener?.('abort', onAbort);
        resolve();
      });
    }
  });
}

export class RetryingLlmAdapter {
  constructor({
    inner,
    maxAttempts = 3,
    baseDelayMs = 200,
    maxDelayMs = 2000,
    sleep,
    random = Math.random,
    onRetry,
  }) {
    this.inner = inner;
    this.maxAttempts = maxAttempts;
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.sleep = sleep;
    this.random = random;
    this.onRetry = onRetry;
    this.kind = inner.kind ?? 'wrapper';
  }

  currentModel() {
    return typeof this.inner?.currentModel === 'function' ? this.inner.currentModel() : null;
  }

  async *stream(request) {
    let attempt = 0;
    for (;;) {
      attempt++;
      const buffered = [];
      let toolUseStarted = false;
      try {
        for await (const ev of this.inner.stream(request)) {
          if (request.signal?.aborted) {
            throw new LlmError(LLM_CODES.ABORTED, 'request aborted');
          }
          if (ev.type === 'tool_call_delta') {
            toolUseStarted = true;
            buffered.push(ev);
            while (buffered.length) yield buffered.shift();
          } else if (toolUseStarted) {
            yield ev;
          } else {
            buffered.push(ev);
          }
        }
        // Normal completion: flush buffered text/usage/finish.
        for (const ev of buffered) yield ev;
        return;
      } catch (err) {
        const info = classifyLlmError(err);
        const code = err?.code ?? info.code;
        if (request.signal?.aborted || info.code === LLM_CODES.ABORTED) throw err;
        if (info.category === 'retryable' && !toolUseStarted) {
          if (attempt < this.maxAttempts) {
            const delayMs = computeBackoff({
              attempt,
              baseDelayMs: this.baseDelayMs,
              maxDelayMs: this.maxDelayMs,
              random: this.random,
            });
            this.onRetry?.({
              attempt,
              maxAttempts: this.maxAttempts,
              code,
              category: 'retryable',
              reason: info.reason,
              status: err?.status,
              delayMs,
              message: err?.message,
              willRetry: true,
            });
            await sleepWithSignal(this.sleep, delayMs, request.signal);
            continue;
          }
          this.onRetry?.({
            attempt,
            maxAttempts: this.maxAttempts,
            code,
            category: 'retryable',
            reason: info.reason,
            status: err?.status,
            delayMs: 0,
            message: err?.message,
            willRetry: false,
            exhausted: true,
          });
          throw err;
        }
        if (toolUseStarted) {
          // Drop after a tool_use block: repair path (K2), not naive retry.
          // Flush any remaining buffered tool deltas, then finish with a typed repair error.
          while (buffered.length) yield buffered.shift();
          this.onRetry?.({
            attempt,
            maxAttempts: this.maxAttempts,
            code,
            category: 'repair',
            reason: 'stream_drop_after_tool_use',
            delayMs: 0,
            message: err?.message,
            willRetry: false,
            repair: true,
          });
          yield {
            type: 'finish',
            reason: 'error',
            error: {
              code: LLM_CODES.STREAM_DROP_AFTER_TOOL_USE,
              message: err?.message ?? 'stream dropped after tool_use',
              category: 'repair',
              originalCode: code,
            },
          };
          return;
        }
        // Fatal or already-emitted impossible without tool use; surface typed error.
        throw err;
      }
    }
  }

  async _call(method, request) {
    if (typeof this.inner[method] !== 'function') return undefined;
    let attempt = 0;
    for (;;) {
      // An abort must not reissue a summarize/repair call after backoff (or issue it at all).
      if (request?.signal?.aborted) {
        throw new LlmError(LLM_CODES.ABORTED, 'request aborted');
      }
      attempt++;
      try {
        return await this.inner[method](request);
      } catch (err) {
        const info = classifyLlmError(err);
        if (info.category !== 'retryable' || request?.signal?.aborted) throw err;
        if (attempt < this.maxAttempts) {
          const delayMs = computeBackoff({
            attempt,
            baseDelayMs: this.baseDelayMs,
            maxDelayMs: this.maxDelayMs,
            random: this.random,
          });
          this.onRetry?.({
            attempt,
            maxAttempts: this.maxAttempts,
            code: err?.code,
            category: 'retryable',
            reason: info.reason,
            delayMs,
            message: err?.message,
            call: method,
            willRetry: true,
          });
          await sleepWithSignal(this.sleep, delayMs, request?.signal);
          continue;
        }
        throw err;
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
