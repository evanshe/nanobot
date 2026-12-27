import { crc32 } from 'node:zlib';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import type { ChatRequest, ChatResponse } from './chat.ts';
import { ChatTransportError } from './errors.ts';
import { nativeArguments, nativeFinish, nativeObject, nativeRecords, nativeString, nativeThinking, nativeUsage, normalizeNativeTurns } from './native-messages.ts';
import type { NativeCallbacks } from './native-messages.ts';
import { parseChatToolCalls } from './values.ts';

const text = (value: Json): ConfigObject => ({ text: nativeString(value) || '(empty)' });
const emptySchema = { type: 'object', properties: {} };
const noop = 'nanobot_noop';
const tool = (block: ConfigObject) => object(block.toolUse);

function blocks(content: Json, fromTool = false): ConfigObject[] {
  if (typeof content === 'string' || content === null) return [text(content)];
  if (!Array.isArray(content)) return [fromTool && object(content) ? { json: content } : text(String(content))];
  const items: ConfigObject[] = [];
  for (const value of content) {
    if (!object(value)) { items.push(text(String(value))); continue; }
    if (['text', 'input_text', 'output_text'].includes(nativeString(value.type)) || 'text' in value) {
      if (value.text) items.push(text(String(value.text)));
      continue;
    }
    if (value.type === 'image_url') {
      const url = nativeString(nativeObject(value.image_url).url), image = /^data:image\/([a-zA-Z0-9.+-]+);base64,(.*)$/su.exec(url);
      if (image) {
        const format = image[1].toLowerCase().replace(/^jpg$/u, 'jpeg');
        const bytes = Buffer.from(image[2], 'base64').toString('base64');
        items.push({ image: { format, source: { bytes } } });
      } else if (url) items.push(text(`(image URL: ${url})`));
      continue;
    }
    const key = ['image', 'document', 'video', 'json', 'searchResult', 'cachePoint', 'guardContent'].find(item => Object.hasOwn(value, item));
    items.push(key ? { [key]: value[key] } : fromTool ? { json: value } : text(JSON.stringify(value)));
  }
  return items.length ? items : [text('')];
}

export function bedrockBody(request: ChatRequest, model: string, extra: ConfigObject, owner?: string): ConfigObject {
  const system: ConfigObject[] = [], messages: ConfigObject[] = [];
  for (const message of request.messages) {
    const content = message.content ?? null;
    if (message.role === 'system') system.push(...blocks(content).filter(block => ['text', 'cachePoint', 'guardContent'].some(key => key in block)));
    if (message.role === 'user') messages.push({ role: 'user', content: blocks(content) });
    if (message.role === 'tool') {
      const result = { toolResult: { toolUseId: nativeString(message.tool_call_id), content: blocks(content, true), status: 'success' } };
      const previous = messages.at(-1);
      if (previous?.role === 'user' && Array.isArray(previous.content)) previous.content.push(result);
      else messages.push({ role: 'user', content: [result] });
    }
    if (message.role === 'assistant') {
      const contentBlocks: ConfigObject[] = [];
      for (const block of nativeThinking(message, owner)) {
        if (block.type === 'thinking' && block.signature) contentBlocks.push({ reasoningContent: { reasoningText: { text: block.thinking, signature: block.signature } } });
        if (block.type === 'redacted_thinking' && block.data) contentBlocks.push({ reasoningContent: { redactedContent: block.data } });
      }
      if (typeof content === 'string' && content || Array.isArray(content)) contentBlocks.push(...blocks(content).filter(block => 'text' in block));
      for (const call of nativeRecords(message.tool_calls)) if (object(call.function)) {
        contentBlocks.push({ toolUse: { name: nativeString(call.function.name), toolUseId: nativeString(call.id), input: nativeArguments(call.function.arguments) } });
      }
      messages.push({ role: 'assistant', content: contentBlocks.length ? contentBlocks : [{ text: '' }] });
    }
  }
  const normalized = normalizeNativeTurns(messages, { text, tool, syntheticUser: [{ text: '(conversation continued)' }] });
  const adaptive = /(?:^|[./-])claude-opus-4-7(?:$|[-:.])/iu.test(model), effort = request.reasoning_effort?.toLowerCase();
  const inferenceConfig: ConfigObject = { maxTokens: Math.max(1, request.max_tokens ?? 4096) };
  if (!adaptive) inferenceConfig.temperature = request.temperature ?? 0.7;
  const body: ConfigObject = { messages: normalized.length ? normalized : [{ role: 'user', content: [text('')] }], inferenceConfig };
  if (system.length) body.system = system;
  const additional = { ...extra };
  if (adaptive && effort && effort !== 'none') additional.thinking = { type: 'adaptive', ...(effort === 'adaptive' ? {} : { effort }), ...nativeObject(extra.thinking) };
  if (Object.keys(additional).length) body.additionalModelRequestFields = additional;
  const tools = (request.tools ?? []).flatMap(value => {
    const fn = object(value.function) ? value.function : value, name = nativeString(fn.name);
    if (!name) return [];
    const spec: ConfigObject = { name, inputSchema: { json: fn.parameters ?? emptySchema } };
    if (fn.description) spec.description = String(fn.description);
    const strict = fn.strict ?? value.strict;
    if (typeof strict === 'boolean') spec.strict = strict;
    return [{ toolSpec: spec }];
  });
  if (tools.length) {
    const choice = request.tool_choice, name = object(choice) ? nativeString(nativeObject(choice.function).name) : '';
    const toolChoice: ConfigObject = choice === 'required' ? { any: {} } : name ? { tool: { name } } : { auto: {} };
    body.toolConfig = { tools, ...(choice !== 'none' ? { toolChoice } : {}) };
  } else if (normalized.some(message => nativeRecords(message.content).some(block => 'toolUse' in block || 'toolResult' in block))) {
    body.toolConfig = { tools: [{ toolSpec: { name: noop, description: 'Internal placeholder for Bedrock tool history validation.', inputSchema: { json: emptySchema } } }] };
  }
  return body;
}

export function parseBedrock(response: ConfigObject, owner?: string): ChatResponse {
  const content = nativeRecords(nativeObject(nativeObject(response.output).message).content), usage = nativeObject(response.usage);
  const calls: ConfigObject[] = [], thinking: ConfigObject[] = [];
  for (const block of content) {
    if (object(block.toolUse) && block.toolUse.name !== noop) calls.push({ id: block.toolUse.toolUseId, function: { name: block.toolUse.name, arguments: block.toolUse.input } });
    const reasoning = nativeObject(block.reasoningContent), visible = nativeObject(reasoning.reasoningText);
    if (typeof visible.text === 'string') thinking.push({ type: 'thinking', thinking: visible.text, signature: nativeString(visible.signature) });
    else if (typeof reasoning.redactedContent === 'string') thinking.push({ type: 'redacted_thinking', data: reasoning.redactedContent });
  }
  return {
    content: content.map(block => nativeString(block.text)).join('') || null,
    reasoning_content: thinking.map(block => nativeString(block.thinking)).join('') || null,
    finish_reason: nativeFinish(response.stopReason),
    tool_calls: parseChatToolCalls(calls),
    usage: nativeUsage(usage.inputTokens, usage.outputTokens, usage.cacheReadInputTokens, usage.cacheWriteInputTokens),
    ...(owner && thinking.length ? { thinking_blocks: thinking.map(block => ({ ...block, _provider_owner: owner })) } : {}),
  };
}

function eventMetadata(headers: Buffer): Record<string, string> {
  const data: Record<string, string> = Object.create(null);
  let offset = 0;
  while (offset < headers.length) {
    const length = headers[offset++];
    if (!length || offset + length + 3 > headers.length) throw new TypeError('Invalid Bedrock event header');
    const name = headers.toString('utf8', offset, offset + length);
    offset += length;
    if (headers[offset++] !== 7) throw new TypeError('Unsupported Bedrock event header type');
    const size = headers.readUInt16BE(offset);
    offset += 2;
    if (offset + size > headers.length) throw new TypeError('Invalid Bedrock event header size');
    data[name] = headers.toString('utf8', offset, offset + size);
    offset += size;
  }
  return data;
}

export async function* bedrockEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ConfigObject> {
  const reader = body.getReader();
  let buffer = Buffer.alloc(0);
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer = Buffer.concat([buffer, chunk.value]);
      while (buffer.length >= 12) {
        const length = buffer.readUInt32BE(0), headersLength = buffer.readUInt32BE(4);
        if (length < 16 || length > 16 * 1024 * 1024 || headersLength > length - 16 || crc32(buffer.subarray(0, 8)) !== buffer.readUInt32BE(8)) throw new TypeError('Invalid Bedrock event prelude');
        if (buffer.length < length) break;
        const frame = buffer.subarray(0, length);
        buffer = buffer.subarray(length);
        if (crc32(frame.subarray(0, -4)) !== frame.readUInt32BE(length - 4)) throw new TypeError('Invalid Bedrock event checksum');
        const headers = eventMetadata(frame.subarray(12, 12 + headersLength));
        const payload: unknown = JSON.parse(frame.toString('utf8', 12 + headersLength, length - 4) || '{}');
        if (!object(payload)) throw new TypeError('Invalid Bedrock event payload');
        if (headers[':message-type'] !== 'event') {
          const code = headers[':exception-type'] || headers[':error-code'] || 'bedrock_stream_error';
          const status = /throttling/iu.test(code) ? 429 : /unavailable|internal/iu.test(code) ? 503 : /validation/iu.test(code) ? 400 : undefined;
          throw new ChatTransportError(nativeString(payload.message) || 'Bedrock stream failed', { status, payload: { ...payload, code } });
        }
        if (headers[':event-type']) yield { [headers[':event-type']]: payload };
      }
    }
    if (buffer.length) throw new ChatTransportError('Bedrock stream ended mid-event', { kind: 'connection' });
  } finally { try { await reader.cancel(); } finally { reader.releaseLock(); } }
}

export async function consumeBedrock(events: AsyncIterable<ConfigObject>, callbacks: NativeCallbacks, owner?: string): Promise<ChatResponse> {
  const content = new Map<number, ConfigObject>();
  let reason: Json = null, usage: ConfigObject = {};
  for await (const event of events) {
    if (object(event.contentBlockStart)) {
      const data = event.contentBlockStart, index = Number(data.contentBlockIndex ?? 0), toolUse = nativeObject(nativeObject(data.start).toolUse);
      if (toolUse.name) {
        content.set(index, { toolUse: { ...toolUse, input: '' } });
        await callbacks.tool({ index, call_id: nativeString(toolUse.toolUseId), name: nativeString(toolUse.name), arguments_delta: '' });
      }
    }
    if (object(event.contentBlockDelta)) {
      const data = event.contentBlockDelta, index = Number(data.contentBlockIndex ?? 0), delta = nativeObject(data.delta), block = content.get(index) ?? {};
      content.set(index, block);
      if (typeof delta.text === 'string') {
        block.text = nativeString(block.text) + delta.text;
        if (delta.text) await callbacks.content(delta.text);
      }
      if (object(delta.toolUse) && object(block.toolUse)) {
        const fragment = nativeString(delta.toolUse.input);
        block.toolUse.input = nativeString(block.toolUse.input) + fragment;
        if (fragment) await callbacks.tool({ index, call_id: nativeString(block.toolUse.toolUseId), name: nativeString(block.toolUse.name), arguments_delta: fragment });
      }
      if (object(delta.reasoningContent)) {
        const current = nativeObject(block.reasoningContent), visible = nativeObject(current.reasoningText), piece = delta.reasoningContent;
        if (typeof piece.text === 'string') {
          visible.text = nativeString(visible.text) + piece.text;
          if (piece.text) await callbacks.reasoning(piece.text);
        }
        if (typeof piece.signature === 'string') visible.signature = piece.signature;
        block.reasoningContent = typeof piece.redactedContent === 'string' ? { redactedContent: piece.redactedContent } : { reasoningText: visible };
      }
    }
    if (object(event.messageStop)) reason = event.messageStop.stopReason ?? reason;
    if (object(event.metadata)) {
      usage = nativeObject(event.metadata.usage);
      if (reason) break;
    }
  }
  if (!reason) throw new ChatTransportError('Bedrock stream ended before a terminal message event', { kind: 'connection' });
  return parseBedrock({ output: { message: { content: [...content.values()] } }, usage, stopReason: reason }, owner);
}
