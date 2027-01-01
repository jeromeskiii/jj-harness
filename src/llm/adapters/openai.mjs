// Live LLM seam adapter: OpenAI-compatible streaming chat completions (zero deps, Node fetch).
import { LlmError, LLM_CODES } from '../errors.mjs';

function omittedImageNote(attachment) {
  const mime = attachment?.mime ?? 'image';
  const digest = attachment?.sha256 ? ` sha256:${attachment.sha256}` : '';
  return `[image omitted ${mime}${digest}]`;
}

function userContentWithImages(message) {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  if (attachments.length === 0) return message.content;
  const parts = [];
  const notes = [];
  if (message.content) parts.push({ type: 'text', text: message.content });
  for (const attachment of attachments) {
    if (attachment?.omitted || typeof attachment?.data !== 'string' || !attachment.data) {
      notes.push(omittedImageNote(attachment));
      continue;
    }
    parts.push({
      type: 'image_url',
      image_url: { url: `data:${attachment.mime};base64,${attachment.data}` },
    });
  }
  if (notes.length > 0) parts.unshift({ type: 'text', text: notes.join('\n') });
  return parts.length > 0 ? parts : (message.content ?? '');
}

export function toOpenAiMessages(messages) {
  return messages.map((m) => {
    if (m.role === 'assistant') {
      const out = { role: 'assistant', content: m.content || null };
      if (m.toolCalls?.length) {
        out.tool_calls = m.toolCalls.map((t) => ({
          id: t.id,
          type: 'function',
          function: { name: t.name, arguments: t.argsRaw ?? '{}' },
        }));
      }
      return out;
    }
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
    if (m.role === 'user') return { role: 'user', content: userContentWithImages(m) };
    return { role: m.role, content: m.content };
  });
}

function toOpenAiTools(tools) {
  return (tools ?? []).map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description ?? '', parameters: t.parameters ?? t.schema },
  }));
}

function mapStatus(status, bodyText) {
  if (status === 401 || status === 403) return new LlmError(LLM_CODES.AUTH, `auth failed (${status}): ${bodyText.slice(0, 200)}`, { status });
  if (status === 429) return new LlmError(LLM_CODES.RATE_LIMIT, `rate limited (429)`, { status });
  if (status >= 500) return new LlmError(LLM_CODES.SERVER, `server error (${status})`, { status });
  if (/context_length|maximum context|too many tokens|context window/i.test(bodyText)) {
    return new LlmError(LLM_CODES.CONTEXT_OVERFLOW, `context overflow (${status})`, { status });
  }
  if (status === 400 && /image|vision|multimodal|does not support/i.test(bodyText)) {
    return new LlmError(
      LLM_CODES.INVALID_REQUEST,
      `this model does not accept image input (${status}): ${bodyText.slice(0, 200)}`,
      { status },
    );
  }
  return new LlmError(LLM_CODES.INVALID_REQUEST, `request failed (${status}): ${bodyText.slice(0, 200)}`, { status });
}

export class OpenAiCompatibleAdapter {
  constructor({ baseUrl, apiKey, model, fetchImpl = globalThis.fetch, extraHeaders = {} }) {
    this.kind = 'openai';
    this.baseUrl = (baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '');
    this.apiKey = apiKey;
    this.model = model;
    this.fetchImpl = fetchImpl;
    this.extraHeaders = extraHeaders;
  }

  async *stream(request) {
    const body = {
      model: request.model ?? this.model,
      messages: toOpenAiMessages(request.messages),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (request.tools?.length) body.tools = toOpenAiTools(request.tools);
    let res;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
          ...this.extraHeaders,
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (err) {
      if (err.name === 'AbortError' || request.signal?.aborted) {
        throw new LlmError(LLM_CODES.ABORTED, 'request aborted');
      }
      throw new LlmError(LLM_CODES.STREAM_DROP, `network error: ${err.message}`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw mapStatus(res.status, text);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let usage = null;
    let finishReason = null;
    let sawDone = false;
    const toolIndexes = new Map();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') {
            sawDone = true;
            continue;
          }
          let json;
          try {
            json = JSON.parse(payload);
          } catch {
            continue;
          }
          if (json.usage) {
            usage = {
              inputTokens: json.usage.prompt_tokens ?? 0,
              outputTokens: json.usage.completion_tokens ?? 0,
              cacheReadTokens: json.usage.prompt_tokens_details?.cached_tokens ?? 0,
              cacheWriteTokens: 0,
            };
          }
          const choice = json.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta ?? {};
          const reasoning =
            typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0
              ? delta.reasoning_content
              : typeof delta.reasoning === 'string' && delta.reasoning.length > 0
                ? delta.reasoning
                : '';
          if (reasoning) {
            yield { type: 'thinking_delta', text: reasoning };
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            yield { type: 'text_delta', text: delta.content };
          }
          for (const tc of delta.tool_calls ?? []) {
            const key = tc.index ?? 0;
            if (!toolIndexes.has(key)) {
              toolIndexes.set(key, { emitted: false });
            }
            const st = toolIndexes.get(key);
            yield {
              type: 'tool_call_delta',
              index: key,
              id: tc.id ?? (st.emitted ? undefined : `call_${key}`),
              name: tc.function?.name,
              argsRawDelta: tc.function?.arguments ?? '',
            };
            st.emitted = true;
          }
          if (choice.finish_reason) finishReason = choice.finish_reason;
        }
      }
    } catch (err) {
      if (err.name === 'AbortError' || request.signal?.aborted) {
        throw new LlmError(LLM_CODES.ABORTED, 'stream aborted');
      }
      throw new LlmError(LLM_CODES.STREAM_DROP, `stream interrupted: ${err.message}`);
    }
    if (finishReason === null && !sawDone) {
      throw new LlmError(LLM_CODES.STREAM_DROP, 'stream ended before finish');
    }
    if (usage) yield { type: 'usage', usage };
    yield { type: 'finish', reason: finishReason ?? 'stop' };
  }

  async _complete(messages, { signal } = {}) {
    let res;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
          ...this.extraHeaders,
        },
        body: JSON.stringify({ model: this.model, messages }),
        signal,
      });
    } catch (err) {
      if (err.name === 'AbortError' || signal?.aborted) {
        throw new LlmError(LLM_CODES.ABORTED, 'request aborted');
      }
      throw new LlmError(LLM_CODES.STREAM_DROP, `network error: ${err.message}`);
    }
    if (!res.ok) {
      throw mapStatus(res.status, await res.text().catch(() => ''));
    }
    const json = await res.json();
    return json.choices?.[0]?.message?.content ?? '';
  }

  async summarize(request) {
    // The compaction subsystem builds a structured transcript prompt; fall back to the legacy
    // JSON transcript for callers that predate the prompt contract.
    const prompt =
      typeof request.prompt === 'string' && request.prompt
        ? request.prompt
        : `Summarize the following conversation for a coding agent. Keep concrete file paths, decisions, tool outcomes and unresolved tasks. Be concise.\n\n${JSON.stringify(request.messages)}`;
    const system =
      typeof request.system === 'string' && request.system
        ? request.system
        : 'You summarize agent session histories into a compact running summary.';
    return this._complete(
      [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
      { signal: request.signal },
    );
  }

  async repairToolArgs(request) {
    const prompt = `Repair the JSON arguments for tool "${request.toolName}". Schema: ${JSON.stringify(request.schema)}.\nInvalid arguments: ${request.rawArgs}\nValidation errors: ${JSON.stringify(request.errors)}\nReturn only valid JSON.`;
    const text = await this._complete(
      [
        { role: 'system', content: 'You fix tool call arguments. Output only JSON, no prose.' },
        { role: 'user', content: prompt },
      ],
      { signal: request.signal },
    );
    const match = text.match(/\{[\s\S]*\}/);
    return match ? match[0] : text.trim();
  }
}
