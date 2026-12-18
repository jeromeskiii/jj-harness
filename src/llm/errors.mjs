// E1: fixed error taxonomy. Retry lives in the LLM seam; loop sees result or final typed error.
export const LLM_CODES = {
  RATE_LIMIT: 'LLM_RATE_LIMIT',
  SERVER: 'LLM_SERVER_ERROR',
  AUTH: 'LLM_AUTH_ERROR',
  CONTEXT_OVERFLOW: 'LLM_CONTEXT_OVERFLOW',
  STREAM_DROP: 'LLM_STREAM_DROP',
  STREAM_DROP_AFTER_TOOL_USE: 'LLM_STREAM_DROP_AFTER_TOOL_USE',
  ABORTED: 'LLM_ABORTED',
  INVALID_REQUEST: 'LLM_INVALID_REQUEST',
  FIXTURE_DERIVATION_MISMATCH: 'FIXTURE_DERIVATION_MISMATCH',
  FIXTURE_TEMPLATE_MISMATCH: 'FIXTURE_TEMPLATE_MISMATCH',
  FIXTURE_EXHAUSTED: 'FIXTURE_EXHAUSTED',
};

export class LlmError extends Error {
  constructor(code, message, { status, retryAfterMs, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'LlmError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function classifyLlmError(err) {
  if (!(err instanceof LlmError)) {
    if (err?.name === 'AbortError') return { category: 'fatal', code: LLM_CODES.ABORTED, reason: 'aborted' };
    return { category: 'fatal', code: err?.code ?? 'LLM_UNKNOWN', reason: 'unknown' };
  }
  switch (err.code) {
    case LLM_CODES.RATE_LIMIT:
      return { category: 'retryable', code: err.code, reason: 'rate_limit' };
    case LLM_CODES.SERVER:
      return { category: 'retryable', code: err.code, reason: 'server_error' };
    case LLM_CODES.STREAM_DROP:
      return { category: 'retryable', code: err.code, reason: 'stream_drop_before_tool_use' };
    case LLM_CODES.STREAM_DROP_AFTER_TOOL_USE:
      return { category: 'repair', code: err.code, reason: 'stream_drop_after_tool_use' };
    case LLM_CODES.AUTH:
      return { category: 'fatal', code: err.code, reason: 'auth_failure' };
    case LLM_CODES.CONTEXT_OVERFLOW:
      return { category: 'fatal', code: err.code, reason: 'context_overflow' };
    case LLM_CODES.ABORTED:
      return { category: 'fatal', code: err.code, reason: 'aborted' };
    default:
      return { category: 'fatal', code: err.code, reason: 'fatal' };
  }
}
