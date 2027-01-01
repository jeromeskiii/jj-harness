// Live LLM seam adapter: Anthropic Messages API streaming (zero deps, Node fetch).
import { LlmError, LLM_CODES } from '../errors.mjs';

export const ANTHROPIC_VERSION = '2026-10-21';
const DEFAULT_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_MAX_TOKENS = 16384;

function messagesUrl(baseUrl) {
  const root = (baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
  return root.endsWith('/v1') ? `${root}/messages` : `${root}/v1/messages`;
}

function cacheControlFor(kind, breakpoints) {
  const bp = (breakpoints ?? []).find((b) => b.kind === kind);
  if (!bp) return undefined;
  const control = { type: 'ephemeral' };
  if (bp.ttl === '1h' || bp.ttl === '5m') control.ttl = bp.ttl;
  return control;
}

function parseToolInput(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function toAnthropicTools(tools, cacheControl) {
  const mapped = (tools ?? []).map((t) => ({
    name: t.name,
    description: t.description ?? '',
    input_schema: t.parameters ?? t.schema ?? { type: 'object', properties: {} },
  }));
  if (cacheControl && mapped.length > 0) {
    mapped[mapped.length - 1] = { ...mapped[mapped.length - 1], cache_control: cacheControl };
  }
  return mapped;
}

function assistantContent(message) {
  if (Array.isArray(message.providerContent) && message.providerContent.length > 0) {
    return message.providerContent;
  }
  const blocks = [];
  if (message.content) blocks.push({ type: 'text', text: message.content });
  for (const call of message.toolCalls ?? []) {
    blocks.push({
      type: 'tool_use',
      id: call.id,
      name: call.name,
      input: parseToolInput(call.argsRaw),
    });
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
}

function omittedImageNote(attachment) {
  const mime = attachment?.mime ?? 'image';
  const digest = attachment?.sha256 ? ` sha256:${attachment.sha256}` : '';
  return `[image omitted ${mime}${digest}]`;
}

function userBlocksWithImages(message) {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  const blocks = [];
  const notes = [];
  if (message.content) blocks.push({ type: 'text', text: message.content });
  for (const attachment of attachments) {
    if (attachment?.omitted || typeof attachment?.data !== 'string' || !attachment.data) {
      notes.push(omittedImageNote(attachment));
      continue;
    }
    blocks.push({
      type: 'image',
      source: { type: 'base64', media_type: attachment.mime, data: attachment.data },
    });
  }
  if (notes.length > 0) blocks.unshift({ type: 'text', text: notes.join('\n') });
  return blocks.length > 0 ? blocks : [{ type: 'text', text: message.content ?? '' }];
}

export function toAnthropicMessages(messages) {
  let system = '';
  const out = [];
  const pushUserBlocks = (blocks) => {
    const last = out[out.length - 1];
    if (last?.role === 'user' && Array.isArray(last.content)) {
      last.content.push(...blocks);
      return;
    }
    out.push({ role: 'user', content: blocks });
  };

  for (const m of messages ?? []) {
    if (m.role === 'system') {
      system = system ? `${system}\n${m.content ?? ''}` : (m.content ?? '');
      continue;
    }
    if (m.role === 'tool') {
      pushUserBlocks([
        {
          type: 'tool_result',
          tool_use_id: m.toolCallId,
          content: m.content ?? '',
          is_error: Boolean(m.isError),
        },
      ]);
      continue;
    }
    if (m.role === 'assistant') {
      out.push({ role: 'assistant', content: assistantContent(m) });
      continue;
    }
    pushUserBlocks(userBlocksWithImages(m));
  }
  return { system, messages: out };
}

function mapStatus(status, bodyText) {
  let errType = '';
  try {
    errType = JSON.parse(bodyText)?.error?.type ?? '';
  } catch {
    /* body may not be JSON */
  }
  if (status === 401 || status === 403 || errType === 'authentication_error' || errType === 'permission_error') {
    return new LlmError(LLM_CODES.AUTH, `auth failed (${status}): ${bodyText.slice(0, 200)}`, { status });
  }
  if (status === 429 || errType === 'rate_limit_error') {
    return new LlmError(LLM_CODES.RATE_LIMIT, 'rate limited (429)', { status });
  }
  if (status === 529 || status >= 500 || errType === 'overloaded_error' || errType === 'api_error') {
    return new LlmError(LLM_CODES.SERVER, `server error (${status})`, { status });
  }
  if (/prompt is too long|context window|too many tokens|context_length/i.test(bodyText)) {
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

function mapStreamError(error) {
  const type = error?.type ?? '';
  const message = error?.message ?? 'stream error';
  if (type === 'authentication_error' || type === 'permission_error') {
    return new LlmError(LLM_CODES.AUTH, message);
  }
  if (type === 'rate_limit_error') return new LlmError(LLM_CODES.RATE_LIMIT, message);
  if (type === 'overloaded_error' || type === 'api_error') return new LlmError(LLM_CODES.SERVER, message);
  if (/prompt is too long|context window|too many tokens/i.test(message)) {
    return new LlmError(LLM_CODES.CONTEXT_OVERFLOW, message);
  }
  return new LlmError(LLM_CODES.INVALID_REQUEST, message);
}

function normalizeUsage(usage, previous = null) {
  const src = { ...(previous?.raw ?? {}), ...(usage ?? {}) };
  const cacheRead = src.cache_read_input_tokens ?? 0;
  const cacheWrite = src.cache_creation_input_tokens ?? 0;
  const uncached = src.input_tokens ?? 0;
  return {
    raw: src,
    usage: {
      inputTokens: uncached + cacheRead + cacheWrite,
      outputTokens: src.output_tokens ?? previous?.usage?.outputTokens ?? 0,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
    },
  };
}

function mapFinishReason(reason) {
  if (reason === 'tool_use') return 'tool_calls';
  if (reason === 'max_tokens') return 'length';
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'stop';
  return reason ?? 'stop';
}

function publicBlock(block) {
  if (!block) return null;
  if (block.type === 'text') return { type: 'text', text: block.text ?? '' };
  if (block.type === 'thinking') {
    const out = { type: 'thinking', thinking: block.thinking ?? '' };
    if (block.signature) out.signature = block.signature;
    return out;
  }
  if (block.type === 'redacted_thinking') return { type: 'redacted_thinking', data: block.data ?? '' };
  if (block.type === 'tool_use') {
    return {
      type: 'tool_use',
      id: block.id,
      name: block.name,
      input: block.input && typeof block.input === 'object' ? block.input : parseToolInput(block._json),
    };
  }
  const { _json, _toolIndex, ...rest } = block;
  return rest;
}

async function* parseSse(reader) {
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName = 'message';
  let dataLines = [];

  const takeEvent = () => {
    if (dataLines.length === 0) return null;
    const data = dataLines.join('\n');
    dataLines = [];
    const name = eventName;
    eventName = 'message';
    return { event: name, data };
  };

  const consumeLine = function* (rawLine) {
    let line = rawLine;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line === '') {
      const ev = takeEvent();
      if (ev) yield ev;
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      yield* consumeLine(line);
    }
  }
  if (buffer) yield* consumeLine(buffer);
  const tail = takeEvent();
  if (tail) yield tail;
}

function textFromContent(content) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : '';
  return content
    .filter((b) => b?.type === 'text')
    .map((b) => b.text ?? '')
    .join('');
}

export class AnthropicMessagesAdapter {
  constructor({
    baseUrl,
    apiKey,
    model,
    fetchImpl = globalThis.fetch,
    extraHeaders = {},
    maxTokens = DEFAULT_MAX_TOKENS,
    apiVersion = ANTHROPIC_VERSION,
  }) {
    this.kind = 'anthropic';
    this.baseUrl = (baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.apiKey = apiKey;
    this.model = model;
    this.fetchImpl = fetchImpl;
    this.extraHeaders = extraHeaders;
    this.maxTokens = maxTokens;
    this.apiVersion = apiVersion;
  }

  headers() {
    return {
      'content-type': 'application/json',
      'x-api-key': this.apiKey ?? '',
      'anthropic-version': this.apiVersion,
      ...this.extraHeaders,
    };
  }

  buildBody(request, { stream }) {
    const converted = toAnthropicMessages(request.messages);
    const systemCache = cacheControlFor('system', request.cacheBreakpoints);
    const toolsCache = cacheControlFor('tools', request.cacheBreakpoints);
    const body = {
      model: request.model ?? this.model,
      max_tokens: request.maxTokens ?? this.maxTokens,
      messages: converted.messages,
      stream,
    };
    if (converted.system) {
      body.system = systemCache
        ? [{ type: 'text', text: converted.system, cache_control: systemCache }]
        : converted.system;
    }
    if (request.tools?.length) body.tools = toAnthropicTools(request.tools, toolsCache);
    return body;
  }

  async *stream(request) {
    let res;
    try {
      res = await this.fetchImpl(messagesUrl(this.baseUrl), {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(this.buildBody(request, { stream: true })),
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

    const blocks = [];
    const toolIndexByBlock = new Map();
    let nextToolIndex = 0;
    let usageState = null;
    let finishReason = null;
    let sawStop = false;

    try {
      for await (const sse of parseSse(res.body.getReader())) {
        if (!sse.data || sse.data === '[DONE]') continue;
        let json;
        try {
          json = JSON.parse(sse.data);
        } catch {
          continue;
        }
        const type = json.type ?? sse.event;
        if (type === 'ping') continue;
        if (type === 'error') throw mapStreamError(json.error ?? json);

        if (type === 'message_start' && json.message?.usage) {
          usageState = normalizeUsage(json.message.usage, usageState);
        }

        if (type === 'content_block_start') {
          const index = json.index ?? blocks.length;
          const started = { ...(json.content_block ?? { type: 'text', text: '' }) };
          if (started.type === 'tool_use') {
            started._json = '';
            started._toolIndex = nextToolIndex;
            toolIndexByBlock.set(index, nextToolIndex);
            nextToolIndex += 1;
            yield {
              type: 'tool_call_delta',
              index: started._toolIndex,
              id: started.id,
              name: started.name,
            };
            if (started.input && typeof started.input === 'object' && Object.keys(started.input).length > 0) {
              started._json = JSON.stringify(started.input);
              yield {
                type: 'tool_call_delta',
                index: started._toolIndex,
                argsRawDelta: started._json,
              };
            }
          }
          blocks[index] = started;
        }

        if (type === 'content_block_delta') {
          const index = json.index ?? 0;
          const block = blocks[index] ?? { type: 'text', text: '' };
          blocks[index] = block;
          const delta = json.delta ?? {};
          if (delta.type === 'text_delta' && delta.text) {
            block.text = `${block.text ?? ''}${delta.text}`;
            yield { type: 'text_delta', text: delta.text };
          } else if (delta.type === 'input_json_delta') {
            block._json = `${block._json ?? ''}${delta.partial_json ?? ''}`;
            yield {
              type: 'tool_call_delta',
              index: block._toolIndex ?? toolIndexByBlock.get(index) ?? 0,
              argsRawDelta: delta.partial_json ?? '',
            };
          } else if (delta.type === 'thinking_delta') {
            block.thinking = `${block.thinking ?? ''}${delta.thinking ?? ''}`;
            if (delta.thinking) yield { type: 'thinking_delta', text: delta.thinking };
          } else if (delta.type === 'signature_delta') {
            block.signature = `${block.signature ?? ''}${delta.signature ?? ''}`;
          }
        }

        if (type === 'content_block_stop') {
          const block = blocks[json.index ?? 0];
          if (block?.type === 'tool_use') {
            if (block._json) block.input = parseToolInput(block._json);
            else if (!block.input || Object.keys(block.input).length === 0) {
              yield {
                type: 'tool_call_delta',
                index: block._toolIndex ?? 0,
                argsRawDelta: '{}',
              };
              block.input = {};
            }
          }
        }

        if (type === 'message_delta') {
          if (json.delta?.stop_reason) finishReason = json.delta.stop_reason;
          if (json.usage) usageState = normalizeUsage(json.usage, usageState);
        }
        if (type === 'message_stop') sawStop = true;
      }
    } catch (err) {
      if (err instanceof LlmError) throw err;
      if (err.name === 'AbortError' || request.signal?.aborted) {
        throw new LlmError(LLM_CODES.ABORTED, 'stream aborted');
      }
      throw new LlmError(LLM_CODES.STREAM_DROP, `stream interrupted: ${err.message}`);
    }

    if (!sawStop && finishReason === null) {
      throw new LlmError(LLM_CODES.STREAM_DROP, 'stream ended before finish');
    }
    const providerContent = blocks.map(publicBlock).filter(Boolean);
    if (providerContent.length > 0) yield { type: 'assistant_blocks', blocks: providerContent };
    if (usageState) yield { type: 'usage', usage: usageState.usage };
    yield { type: 'finish', reason: mapFinishReason(finishReason) };
  }

  async _complete(messages, { signal } = {}) {
    let res;
    try {
      res = await this.fetchImpl(messagesUrl(this.baseUrl), {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(this.buildBody({ messages, model: this.model }, { stream: false })),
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
    return textFromContent(json.content);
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
