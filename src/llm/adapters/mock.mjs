// Deterministic scripted adapter for tests and fixture recording (zero network).
// Script entries:
//  { kind:'stream', text?, toolCalls?:[{id,name,argsRaw,split?}], usage?, finishReason?, fail? }
//  { kind:'summarize', summary }
//  { kind:'repair', argsRaw }
import { LlmError, LLM_CODES } from '../errors.mjs';

export class MockLlmAdapter {
  constructor({ script = [], assertRequests = null } = {}) {
    this.script = [...script];
    this.kind = 'mock';
    this.requests = [];
    this.assertRequests = assertRequests;
  }

  _next(kind) {
    const idx = this.script.findIndex((item) => (item.kind ?? 'stream') === kind);
    if (idx === -1) {
      throw new LlmError(LLM_CODES.FIXTURE_EXHAUSTED, `mock script has no ${kind} entry left`);
    }
    const [item] = this.script.splice(idx, 1);
    return item;
  }

  async *stream(request) {
    this.requests.push(request);
    const item = this._next('stream');
    if (item.fail && !item.fail.afterToolUse) {
      const { code, status, message } = item.fail;
      throw new LlmError(code ?? LLM_CODES.SERVER, message ?? 'scripted failure', { status });
    }
    if (item.thinking) {
      yield { type: 'thinking_delta', text: item.thinking };
    }
    if (item.text) {
      yield { type: 'text_delta', text: item.text };
    }
    if (item.fail?.afterText) {
      const { code, status, message } = item.fail;
      throw new LlmError(code ?? LLM_CODES.STREAM_DROP, message ?? 'stream dropped after text', { status });
    }
    for (let i = 0; i < (item.toolCalls ?? []).length; i++) {
      const call = item.toolCalls[i];
      const raw = call.argsRaw ?? '{}';
      const mid = Math.max(1, Math.floor(raw.length / 2));
      yield { type: 'tool_call_delta', index: i, id: call.id ?? `call_${i}`, name: call.name };
      if (call.split === false) {
        yield { type: 'tool_call_delta', index: i, argsRawDelta: raw };
      } else {
        yield { type: 'tool_call_delta', index: i, argsRawDelta: raw.slice(0, mid) };
        yield { type: 'tool_call_delta', index: i, argsRawDelta: raw.slice(mid) };
      }
      if (item.fail?.afterToolUse && item.fail.afterIndex === i) {
        const { code, status, message } = item.fail;
        throw new LlmError(code ?? LLM_CODES.STREAM_DROP, message ?? 'stream dropped after tool_use', { status });
      }
    }
    if (item.fail?.afterToolUse) {
      const { code, status, message } = item.fail;
      throw new LlmError(code ?? LLM_CODES.STREAM_DROP, message ?? 'stream dropped after tool_use', { status });
    }
    const usage = item.usage ?? {
      inputTokens: 100 + this.requests.length * 10,
      outputTokens: 20,
      cacheReadTokens: item.cacheReadTokens ?? 0,
      cacheWriteTokens: item.cacheWriteTokens ?? 0,
    };
    yield { type: 'usage', usage };
    yield { type: 'finish', reason: item.finishReason ?? (item.toolCalls?.length ? 'tool_calls' : 'stop') };
  }

  async summarize() {
    const item = this._next('summarize');
    return item.summary;
  }

  async repairToolArgs() {
    const item = this._next('repair');
    return item.argsRaw;
  }
}
