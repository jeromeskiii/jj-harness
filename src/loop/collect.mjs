// Streaming collection helper: normalized deltas -> assistant text + raw JSON tool-arg strings + usage.
export async function collectStream(llm, request) {
  const result = {
    text: '',
    thinking: '',
    toolCalls: [],
    usage: null,
    finishReason: 'stop',
    error: null,
    deltas: [],
    assistantBlocks: null,
  };
  const byIndex = new Map();
  let sawFinish = false;
  for await (const ev of llm.stream(request)) {
    result.deltas.push(ev);
    switch (ev.type) {
      case 'thinking_delta':
        result.thinking += ev.text ?? '';
        break;
      case 'text_delta':
        result.text += ev.text ?? '';
        break;
      case 'tool_call_delta': {
        const index = ev.index ?? result.toolCalls.length;
        let call = byIndex.get(index);
        if (!call) {
          call = { id: ev.id ?? `call_${index}`, name: '', argsRaw: '' };
          byIndex.set(index, call);
          result.toolCalls[index] = call;
        }
        if (ev.id) call.id = ev.id;
        if (ev.name) call.name = ev.name;
        if (typeof ev.argsRawDelta === 'string') call.argsRaw += ev.argsRawDelta;
        else if (typeof ev.argsRaw === 'string') call.argsRaw = ev.argsRaw;
        break;
      }
      case 'usage':
        result.usage = ev.usage ?? result.usage;
        break;
      case 'assistant_blocks':
        result.assistantBlocks = ev.blocks ?? result.assistantBlocks;
        break;
      case 'finish':
        sawFinish = true;
        result.finishReason = ev.reason ?? result.finishReason;
        result.error = ev.error ?? null;
        break;
      default:
        break;
    }
  }
  result.toolCalls = (result.toolCalls ?? []).filter(Boolean);
  if (!sawFinish) {
    result.finishReason = 'error';
    result.error = {
      code: 'LLM_STREAM_DROP',
      message: 'stream ended without a finish event',
      category: 'repair',
    };
  }
  return result;
}
