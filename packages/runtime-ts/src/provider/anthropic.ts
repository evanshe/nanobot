import { createHash, randomUUID } from 'node:crypto';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import type { ChatRequest, ChatResponse } from './chat.ts';
import { ChatTransportError } from './errors.ts';
import { nativeArguments, nativeCacheTools, nativeFinish, nativeObject, nativeRecords, nativeString, nativeThinking, nativeUsage, normalizeNativeTurns } from './native-messages.ts';
import type { NativeCallbacks } from './native-messages.ts';
import { parseChatToolCalls } from './values.ts';

const text = (value: Json): ConfigObject => ({ type: 'text', text: nativeString(value) });
const tool = (block: ConfigObject): boolean => block.type === 'tool_use';
const emptySchema = { type: 'object', properties: {} };
const versions: Readonly<Record<string, number>> = { opus: 407, sonnet: 500, fable: 500, mythos: 500 };

function userContent(content: Json): Json {
  if (typeof content === 'string' || content === null) return content || '(empty)';
  if (!Array.isArray(content)) return JSON.stringify(content);
  const converted: ConfigObject[] = [];
  for (const value of content) {
    if (!object(value)) { converted.push(text(String(value))); continue; }
    if (value.type === 'image_url') {
      const url = nativeString(nativeObject(value.image_url).url);
      if (!url) continue;
      const image = /^data:(image\/\w+);base64,(.+)$/su.exec(url);
      converted.push({ type: 'image', source: image ? { type: 'base64', media_type: image[1], data: image[2] } : { type: 'url', url } });
    } else if (!value.type) converted.push(text(JSON.stringify(value)));
    else {
      const { _meta: _internal, ...block } = value;
      converted.push(block);
    }
  }
  return converted.length ? converted : '(empty)';
}

function wireToolId(id: string): string {
  if (!id || /^[a-zA-Z0-9_-]+$/u.test(id)) return id;
  const prefix = id.replace(/[^a-zA-Z0-9_-]/gu, '_').slice(0, 48).replace(/^_+|_+$/gu, '') || 'toolu';
  return prefix + '_' + createHash('sha1').update(id).digest('hex').slice(0, 8);
}

function textOrBlocks(value: Json): Json[] {
  return Array.isArray(value) ? value : [text(value)];
}

export function anthropicBody(request: ChatRequest, model: string, owner?: string): ConfigObject {
  let system: Json = '';
  const messages: ConfigObject[] = [], ids = new Set<string>(), pending = new Map<string, string[]>();
  for (const message of request.messages) {
    const content = message.content ?? null;
    if (message.role === 'system') system = Array.isArray(content) ? structuredClone(content) : nativeString(content);
    if (message.role === 'user') messages.push({ role: 'user', content: userContent(content) });
    if (message.role === 'assistant') {
      const blocks = nativeThinking(message, owner).flatMap<ConfigObject>(block => {
        if (block.type === 'redacted_thinking' && typeof block.data === 'string') return [{ type: 'redacted_thinking', data: block.data }];
        if (block.type === 'thinking' && nativeString(block.signature)) return [{ type: 'thinking', thinking: nativeString(block.thinking), signature: block.signature }];
        return [];
      });
      if (typeof content === 'string' && content) blocks.push(text(content));
      if (Array.isArray(content)) for (const block of content) blocks.push(object(block) && block.type ? block : text(object(block) ? JSON.stringify(block) : String(block)));
      for (const call of nativeRecords(message.tool_calls)) {
        const fn = nativeObject(call.function), id = nativeString(call.id);
        const base = wireToolId(id) || 'toolu_' + randomUUID().replaceAll('-', '').slice(0, 22);
        let unique = base, index = 2;
        while (ids.has(unique)) unique = `${base}__dedupe_${index++}`;
        ids.add(unique);
        if (id) pending.set(id, [...pending.get(id) ?? [], unique]);
        blocks.push({ type: 'tool_use', id: unique, name: nativeString(fn.name), input: nativeArguments(fn.arguments) });
      }
      messages.push({ role: 'assistant', content: blocks.length ? blocks : [text('')] });
    }
    if (message.role === 'tool') {
      const id = nativeString(message.tool_call_id);
      const result = { type: 'tool_result', tool_use_id: pending.get(id)?.shift() || wireToolId(id), content: Array.isArray(content) ? userContent(content) : nativeString(content) || (content ? JSON.stringify(content) : '') };
      const previous = messages.at(-1);
      if (previous?.role === 'user') previous.content = [...textOrBlocks(previous.content), result];
      else messages.push({ role: 'user', content: [result] });
    }
  }
  const normalized = normalizeNativeTurns(messages, { text, tool, syntheticUser: '(conversation continued)' });
  const mark = (value: Json): Json => {
    const blocks = textOrBlocks(value), last = blocks.at(-1);
    if (object(last)) blocks[blocks.length - 1] = { ...last, cache_control: { type: 'ephemeral' } };
    return blocks;
  };
  if (system && (!Array.isArray(system) || system.length)) system = mark(system);
  if (normalized.length >= 3) normalized[normalized.length - 2].content = mark(normalized[normalized.length - 2].content);
  const max = Math.max(1, request.max_tokens ?? 4096), effort = request.reasoning_effort?.toLowerCase() ?? '';
  const match = /claude-([a-z]+)-(\d+)(?:-(\d{1,2})(?=-|$))?/u.exec(model.toLowerCase());
  const family = match?.[1] ?? '', version = Number(match?.[2] ?? 0) * 100 + Number(match?.[3] ?? 0);
  const adaptiveOnly = version >= (versions[family] ?? Infinity);
  const sampling = !adaptiveOnly && model.toLowerCase() !== 'claude-mythos-preview';
  const thinking = Boolean(effort && effort !== 'none');
  const body: ConfigObject = { model, messages: normalized, max_tokens: max };
  if (system && (!Array.isArray(system) || system.length)) body.system = system;
  if (effort === 'none' && ['opus', 'sonnet'].includes(family) && version >= 500) body.thinking = { type: 'disabled' };
  else if (effort === 'adaptive') {
    body.thinking = { type: 'adaptive' };
    if (sampling) body.temperature = 1;
  } else if (thinking && adaptiveOnly) {
    body.thinking = { type: 'adaptive' };
    body.output_config = { effort };
  } else if (thinking) {
    const budget = effort === 'low' ? 1024 : effort === 'high' ? Math.max(8192, max) : 4096;
    body.thinking = { type: 'enabled', budget_tokens: budget };
    body.max_tokens = Math.max(max, budget + 4096);
    if (sampling) body.temperature = 1;
  } else if (sampling) body.temperature = request.temperature ?? 0.7;
  if (request.tools?.length) {
    const tools = request.tools.map(value => {
      const fn = object(value.function) ? value.function : value;
      return { name: nativeString(fn.name), input_schema: fn.parameters ?? emptySchema, ...(fn.description ? { description: fn.description } : {}), ...(value.cache_control ? { cache_control: value.cache_control } : {}) };
    });
    nativeCacheTools(tools, item => nativeString(item.name));
    body.tools = tools;
    const choice = request.tool_choice, name = object(choice) ? nativeString(nativeObject(choice.function).name) : '';
    if (thinking || choice !== 'none') body.tool_choice = thinking ? { type: 'auto' } : choice === 'required' ? { type: 'any' } : name ? { type: 'tool', name } : { type: 'auto' };
  }
  return body;
}

export function parseAnthropic(response: ConfigObject, owner?: string): ChatResponse {
  const content = nativeRecords(response.content), usage = nativeObject(response.usage);
  const thinking = content.filter(block => block.type === 'thinking' || block.type === 'redacted_thinking');
  return {
    content: content.filter(block => block.type === 'text').map(block => nativeString(block.text)).join('') || null,
    reasoning_content: thinking.map(block => nativeString(block.thinking)).join('') || null,
    finish_reason: nativeFinish(response.stop_reason),
    tool_calls: parseChatToolCalls(content.filter(tool).map(block => ({ id: block.id, function: { name: block.name, arguments: block.input } }))),
    usage: nativeUsage(usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens),
    ...(owner && thinking.length ? { thinking_blocks: thinking.map(block => ({ ...block, _provider_owner: owner })) } : {}),
  };
}

export async function consumeAnthropic(events: AsyncIterable<ConfigObject>, callbacks: NativeCallbacks, owner?: string): Promise<ChatResponse> {
  const blocks = new Map<number, ConfigObject>();
  let usage: ConfigObject = {}, reason: Json = null;
  for await (const event of events) {
    const index = typeof event.index === 'number' ? event.index : 0, frame = nativeObject(event.delta), block = blocks.get(index);
    switch (event.type) {
      case 'message_start': usage = nativeObject(nativeObject(event.message).usage); break;
      case 'content_block_start': {
        const started = nativeObject(event.content_block);
        blocks.set(index, started);
        if (tool(started)) await callbacks.tool({ index, call_id: nativeString(started.id), name: nativeString(started.name), arguments_delta: '' });
        break;
      }
      case 'content_block_delta':
        if (!block) break;
        if (frame.type === 'text_delta') {
          const delta = nativeString(frame.text);
          block.text = nativeString(block.text) + delta;
          if (delta) await callbacks.content(delta);
        } else if (frame.type === 'thinking_delta') {
          const delta = nativeString(frame.thinking);
          block.thinking = nativeString(block.thinking) + delta;
          if (delta) await callbacks.reasoning(delta);
        } else if (frame.type === 'signature_delta') block.signature = nativeString(block.signature) + nativeString(frame.signature);
        else if (frame.type === 'input_json_delta') {
          const delta = nativeString(frame.partial_json);
          block.input = nativeString(block.input) + delta;
          if (delta) await callbacks.tool({ index, call_id: nativeString(block.id), name: nativeString(block.name), arguments_delta: delta });
        }
        break;
      case 'message_delta':
        reason = frame.stop_reason ?? reason;
        usage = { ...usage, ...nativeObject(event.usage) };
        break;
      case 'error': {
        const error = nativeObject(event.error);
        throw new ChatTransportError(nativeString(error.message) || 'Anthropic stream failed', { payload: error });
      }
      case 'message_stop':
        if (reason) return parseAnthropic({ content: [...blocks.values()], stop_reason: reason, usage }, owner);
        break;
    }
  }
  throw new ChatTransportError('Anthropic stream ended before a terminal message event', { kind: 'connection' });
}
