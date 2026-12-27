import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import type { ResponsesCapture } from './responses-state.ts';
import type { ChatRequest, ChatResponse } from './chat.ts';
import { ChatTransportError } from './errors.ts';
import { chatUsage, parseChatToolCalls, replayChatArguments } from './values.ts';
import type { ChatToolDelta, ChatUsage } from './values.ts';

const records = (value: Json | undefined): ConfigObject[] => Array.isArray(value) ? value.filter(object) : [];
const string = (value: Json | undefined): string => typeof value === 'string' ? value : '';
const callId = (value: Json | undefined): string => (string(value) || 'call_0').split('|', 1)[0];

function inputImage(block: ConfigObject): ConfigObject | undefined {
  const image = object(block.image_url) ? block.image_url : {};
  const url = string(image.url ?? block.image_url), id = string(block.file_id);
  const detail = string(block.detail ?? image.detail) || 'auto';
  if (!['low', 'high', 'auto', 'original'].includes(detail)) return;
  if (url || id) return { type: 'input_image', detail, ...(url ? { image_url: url } : { file_id: id }) };
}

function toolOutput(value: Json): Json {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value) || !value.length) return JSON.stringify(value);
  const converted: ConfigObject[] = [];
  for (const block of value) {
    if (!object(block)) return JSON.stringify(value);
    let item: ConfigObject | undefined;
    if (['text', 'input_text'].includes(string(block.type)) && typeof block.text === 'string' &&
        Object.keys(block).every(key => ['type', 'text', '_meta'].includes(key))) item = { type: 'input_text', text: block.text };
    if (['image_url', 'input_image'].includes(string(block.type)) &&
        Object.keys(block).every(key => ['type', 'image_url', 'file_id', 'detail', '_meta'].includes(key)) &&
        (!object(block.image_url) || Object.keys(block.image_url).every(key => ['url', 'detail'].includes(key)))) item = inputImage(block);
    if (['file', 'input_file'].includes(string(block.type)) &&
        Object.keys(block).every(key => ['type', 'file_data', 'file_id', 'file_url', 'filename', '_meta'].includes(key)) &&
        ['file_data', 'file_id', 'file_url'].some(key => string(block[key]))) {
      item = { type: 'input_file' };
      for (const key of ['file_data', 'file_id', 'file_url', 'filename']) if (string(block[key])) item[key] = block[key];
    }
    if (!item) return JSON.stringify(value);
    converted.push(item);
  }
  return converted;
}

export function responsesBody(request: ChatRequest, messages: readonly ConfigObject[], model: string,
  options: { temperature: boolean; reasoningReplay?: 'plaintext' | 'encrypted'; reasoningNone?: boolean }): ConfigObject {
  let instructions: string | null = null;
  const input: ConfigObject[] = [];
  for (const [index, message] of messages.entries()) {
    const content = message.content;
    switch (message.role) {
      case 'system':
        instructions = string(content) || null;
        break;
      case 'user': {
        const blocks = records(content).flatMap(block => {
          if (block.type === 'text') return [{ type: 'input_text', text: string(block.text) }];
          if (block.type === 'image_url') {
            const image = inputImage({ image_url: block.image_url, detail: 'auto' });
            if (image) return [image];
          }
          return [];
        });
        input.push({ role: 'user', content: blocks.length ? blocks : [{ type: 'input_text', text: string(content) }] });
        break;
      }
      case 'assistant':
        if (options.reasoningReplay === 'plaintext' && string(message.reasoning_content)) {
          input.push({ type: 'reasoning', content: [{ type: 'reasoning_text', text: message.reasoning_content }] });
        }
        if (string(content)) input.push({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: content }] });
        for (const call of records(message.tool_calls)) {
          const fn = object(call.function) ? call.function : {};
          input.push({ type: 'function_call', call_id: callId(call.id) || `call_${index}`, name: fn.name ?? null, arguments: replayChatArguments(fn.arguments) });
        }
        break;
      case 'tool':
        input.push({ type: 'function_call_output', call_id: callId(message.tool_call_id), output: toolOutput(content ?? null) });
        break;
    }
  }
  const body: ConfigObject = { model, instructions, input, store: false, stream: false, max_output_tokens: Math.max(1, request.max_tokens ?? 4096) };
  if (options.temperature) body.temperature = request.temperature ?? 0.7;
  const effort = request.reasoning_effort;
  const reasoning = Boolean(effort && effort.toLowerCase() !== 'none');
  if (effort && (reasoning || options.reasoningNone)) body.reasoning = { effort };
  if ((!options.temperature || reasoning) && options.reasoningReplay === 'encrypted') body.include = ['reasoning.encrypted_content'];
  if (request.tools?.length) {
    body.tools = request.tools.flatMap(tool => {
      const fn = tool.type === 'function' && object(tool.function) ? tool.function : tool;
      return string(fn.name) ? [{ type: 'function', name: fn.name, description: string(fn.description), parameters: object(fn.parameters) ? fn.parameters : {}, strict: fn.strict === true }] : [];
    });
    const choice = request.tool_choice;
    body.tool_choice = object(choice) && choice.type === 'function' && object(choice.function) ? { type: 'function', name: choice.function.name ?? '' } : choice ?? 'auto';
  }
  return body;
}

function finishReason(response: ConfigObject): string {
  if (response.status === 'incomplete') return object(response.incomplete_details) && response.incomplete_details.reason === 'content_filter' ? 'content_filter' : 'length';
  return 'stop';
}

function separate(left: string, right: string): string {
  return left && right && !/\s$/u.test(left) && !/^\s/u.test(right) ? '\n' + right : right;
}

function reasoningText(output: readonly ConfigObject[]): string {
  let reasoning = '';
  for (const item of output) {
    if (item.type !== 'reasoning') continue;
    const parts = [string(item.content), ...records(item.content).map(block => string(block.text)), ...records(item.summary).filter(block => block.type === 'summary_text').map(block => string(block.text))];
    for (const part of parts) if (part) reasoning += separate(reasoning, part);
  }
  return reasoning;
}

function toolRequest(item: ConfigObject): ConfigObject {
  return { id: `${string(item.call_id)}|${string(item.id) || 'fc_0'}`, function: { name: string(item.name), arguments: item.arguments ?? null } };
}

function responseFailure(response: ConfigObject): never {
  const error = object(response.error) ? response.error : response;
  throw new ChatTransportError(string(error.message) || 'Responses API request failed', { payload: error });
}

export function parseResponses(response: ConfigObject): ChatResponse {
  if (['failed', 'cancelled'].includes(string(response.status))) return responseFailure(response);
  const output = records(response.output), blocks = output.filter(item => item.type === 'message').flatMap(item => records(item.content));
  const refusal = blocks.some(block => block.type === 'refusal');
  const content = blocks.map(block => block.type === 'refusal' ? string(block.refusal) : block.type === 'output_text' ? string(block.text) : '').join('');
  const usage = object(response.usage) ? chatUsage({ usage: { prompt_tokens: response.usage.input_tokens ?? 0, completion_tokens: response.usage.output_tokens ?? 0, total_tokens: response.usage.total_tokens ?? 0, prompt_tokens_details: response.usage.input_tokens_details ?? null } }) : null;
  return { content: content || null, reasoning_content: reasoningText(output) || null, finish_reason: refusal ? 'refusal' : finishReason(response), tool_calls: parseChatToolCalls(output.filter(item => item.type === 'function_call').map(toolRequest)), usage };
}

export function isHostedSearch(tool: unknown): boolean {
  return object(tool) && /^web_search(?:_|$)/u.test(string(tool.type));
}

export function managedHostedSearch(body: ConfigObject, includeSources: boolean): void {
  if (!Array.isArray(body.tools)) return;
  const hosted = body.tools.find(isHostedSearch);
  if (!hosted) return;
  body.tools = body.tools.filter(tool => {
    if (isHostedSearch(tool)) return tool === hosted;
    return !object(tool) || tool.type !== 'function' || (object(tool.function) ? tool.function.name : tool.name) !== 'web_search';
  });
  if (includeSources) body.include = [...new Set([...(Array.isArray(body.include) ? body.include : []), 'web_search_call.action.sources'])];
}

function hostedSearchDelta(item: ConfigObject, event: ConfigObject): ChatToolDelta | undefined {
  if (item.type !== 'web_search_call' || !['response.output_item.added', 'response.output_item.done'].includes(string(event.type))) return;
  const id = string(item.id ?? item.call_id ?? event.item_id);
  if (!id) return;
  const action = object(item.action) ? item.action : {};
  const queries = Array.isArray(action.queries) ? action.queries.map(query => string(query).trim()).filter(Boolean).slice(0, 4).join('\n') : '';
  const query = (queries || ['query', 'pattern', 'url'].map(key => string(action[key]).trim()).find(Boolean) || '').slice(0, 1000);
  const phase = event.type === 'response.output_item.added' ? 'start' : 'end';
  const sources = records(action.sources).flatMap(source => {
    const url = string(source.url).trim().slice(0, 2048), title = string(source.title).trim().slice(0, 300);
    return /^https?:\/\//iu.test(url) ? [{ url, ...(title ? { title } : {}) }] : [];
  }).slice(0, 8);
  return {
    kind: 'hosted_tool', phase, index: typeof event.output_index === 'number' ? event.output_index : 0,
    call_id: id, name: 'web_search', arguments_delta: '', arguments: query ? { query } : {},
    result: phase === 'end' ? { status: string(item.status) || 'completed', ...(sources.length ? { sources } : {}) } : null,
  };
}

function xaiSearchDelta(item: ConfigObject, event: ConfigObject): ChatToolDelta | undefined {
  const customInput = event.type === 'response.custom_tool_call_input.done';
  const xSearch = item.type === 'x_search_call';
  const customEnd = item.type === 'custom_tool_call' && string(item.name).startsWith('x_');
  if (!customInput && !(xSearch && event.type === 'response.output_item.added') &&
      !(event.type === 'response.output_item.done' && (xSearch || customEnd))) return;
  const id = string(item.id ?? item.call_id ?? event.item_id ?? event.call_id ?? event.id);
  if (!id) return;
  const phase = event.type === 'response.output_item.done' ? 'end' : 'start';
  let args: Json | undefined = customInput ? event.input ?? event.arguments : xSearch ? item.action : item.input ?? item.arguments;
  if (typeof args === 'string') {
    try { args = JSON.parse(args) as Json; } catch { args = undefined; }
  }
  return {
    kind: 'hosted_tool', phase, index: typeof event.output_index === 'number' ? event.output_index : 0,
    call_id: id, name: 'x_search', arguments_delta: '', arguments: object(args) ? args : {},
    result: phase === 'end' ? customEnd ? { name: item.name } : { status: string(item.status) || 'completed' } : null,
  };
}

export class IncompleteXaiSearch extends ChatTransportError {
  readonly usage: ChatUsage | null;
  readonly emitted: boolean;
  constructor(usage: ChatUsage | null, emitted: boolean) {
    super('xAI ended the response before its hosted search completed.', { kind: 'incomplete_hosted_tool', shouldRetry: false });
    this.usage = usage;
    this.emitted = emitted;
  }
}

type StreamCallbacks = { content(text: string): Promise<void>; reasoning(text: string): Promise<void>; tool(delta: ChatToolDelta): Promise<void> };

export async function consumeResponses(events: AsyncIterable<ConfigObject>, callbacks: StreamCallbacks, capture?: ResponsesCapture, xai = false): Promise<ChatResponse> {
  const toolItems = new Map<string, { item: ConfigObject; index: number; done: boolean }>();
  const activeSearch = new Map<string, ChatToolDelta>();
  const ids = new Map<string, string>(), refusals = new Map<string, string>();
  let content = '', reasoning = '', refusalText = '', summaryKey = '';
  let refusal = false;
  async function appendText(text: string) { if (text) { content += text; await callbacks.content(text); } }
  async function appendReasoning(text: string) { if (text) { reasoning += text; await callbacks.reasoning(text); } }
  async function emitTool(item: ConfigObject, index: number, delta = '') {
    await callbacks.tool({ index, call_id: string(item.call_id), name: string(item.name), arguments_delta: delta });
  }
  for await (const event of events) {
    const item = object(event.item) ? event.item : {}, delta = string(event.delta);
    const id = string(event.call_id ?? item.call_id) || ids.get(string(event.item_id)) || '';
    const xaiSearch = xai ? xaiSearchDelta(item, event) : undefined;
    if (xaiSearch) {
      if (xaiSearch.phase === 'start') activeSearch.set(xaiSearch.call_id, xaiSearch);
      else activeSearch.delete(xaiSearch.call_id);
    }
    const hosted = xaiSearch ?? hostedSearchDelta(item, event);
    if (hosted) await callbacks.tool(hosted);
    switch (event.type) {
      case 'response.output_text.delta':
        await appendText(delta);
        break;
      case 'response.refusal.delta':
      case 'response.refusal.done': {
        refusal = true;
        const key = JSON.stringify([event.item_id, event.content_index]), previous = refusals.get(key) ?? '', whole = string(event.refusal);
        const text = event.type === 'response.refusal.delta' ? delta : whole.startsWith(previous) ? whole.slice(previous.length) : '';
        refusals.set(key, previous + text);
        refusalText += text;
        await appendText(text);
        break;
      }
      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta': {
        const key = typeof event.summary_index === 'number' ? JSON.stringify([event.item_id, event.summary_index]) : '';
        await appendReasoning(key && summaryKey && key !== summaryKey ? separate(reasoning, delta) : delta);
        if (key) summaryKey = key;
        break;
      }
      case 'response.reasoning_text.done':
      case 'response.reasoning_summary_text.done':
      case 'response.reasoning_summary_part.done':
        if (!reasoning) await appendReasoning(string(event.text ?? (object(event.part) ? event.part.text : null)));
        break;
      case 'response.output_item.added':
        if (item.type === 'function_call' && id) {
          const index = typeof event.output_index === 'number' ? event.output_index : toolItems.size;
          ids.set(string(item.id), id); toolItems.set(id, { item, index, done: false });
          await emitTool(item, index);
        }
        break;
      case 'response.function_call_arguments.delta':
      case 'response.function_call_arguments.done': {
        const tool = toolItems.get(id);
        if (tool) {
          if (event.type.endsWith('.done')) tool.item.arguments = event.arguments ?? null;
          else { tool.item.arguments = string(tool.item.arguments) + delta; if (delta) await emitTool(tool.item, tool.index, delta); }
        }
        break;
      }
      case 'response.output_item.done':
        if (capture && typeof event.output_index === 'number') capture.items.set(event.output_index, item);
        if (item.type === 'function_call' && id) {
          const previous = toolItems.get(id);
          toolItems.set(id, { item: { ...previous?.item, ...item, arguments: item.arguments ?? previous?.item.arguments ?? null }, index: previous?.index ?? toolItems.size, done: true });
          if (!previous) await emitTool(item, toolItems.size - 1, string(item.arguments));
        }
        if (item.type === 'reasoning' && !reasoning) await appendReasoning(reasoningText([item]));
        break;
      case 'response.completed':
      case 'response.incomplete': {
        const response = object(event.response) ? event.response : {};
        if (capture && event.type === 'response.completed') capture.completed = response;
        const parsed = parseResponses({ status: event.type.endsWith('.incomplete') ? 'incomplete' : 'completed', ...response });
        const terminalRefusal = records(response.output).filter(output => output.type === 'message').flatMap(output => records(output.content)).filter(block => block.type === 'refusal').map(block => string(block.refusal)).join('');
        if (terminalRefusal.startsWith(refusalText)) await appendText(terminalRefusal.slice(refusalText.length));
        if (!content && parsed.content) await appendText(parsed.content);
        if (!reasoning) await appendReasoning(parsed.reasoning_content ?? '');
        if (activeSearch.size) {
          for (const search of activeSearch.values()) await callbacks.tool({ ...search, phase: 'error', result: null, error: 'xAI ended the response before this hosted tool completed.' });
          throw new IncompleteXaiSearch(parsed.usage, Boolean(content || reasoning));
        }
        const tools = [...toolItems.values()].filter(value => value.done).map(value => toolRequest(value.item));
        return { ...parsed, content: content || null, reasoning_content: reasoning || null, finish_reason: refusal ? 'refusal' : parsed.finish_reason, tool_calls: parseChatToolCalls(tools) };
      }
      case 'error':
      case 'response.failed':
        return responseFailure(object(event.response) ? event.response : event);
    }
  }
  throw new ChatTransportError('Model stream ended before a terminal response event was received', { kind: 'connection' });
}

export const responsesCompactionFeatures = ['context_management', 'compact_threshold', 'compaction_trigger', 'compaction'] as const;
const responsesFeatures = ['responses', 'response api', 'responses api', 'responses endpoint', 'max_output_tokens', 'instructions', 'previous_response_id', 'input_image'];

export function unsupportedResponses(error: unknown, features: readonly string[] = responsesFeatures): boolean {
  if (!(error instanceof ChatTransportError) || ![400, 404, 422].includes(error.status ?? 0)) return false;
  const payload = error.payload;
  const details = payload && object(payload.error) ? payload.error : payload;
  if (details) {
    const code = string(details.code);
    if (['invalid_value', 'unsupported_value'].includes(code)) return false;
    if (['unknown_parameter', 'unsupported_parameter', 'unrecognized_parameter'].includes(code) &&
        features.includes(string(details.param).split(/[.[]/u, 1)[0])) return true;
  }
  const feature = features.join('|');
  const rejected = new RegExp(
    `(?:unknown|unrecognized|unsupported)\\s+(?:parameter|field|request argument(?: supplied)?|input type|endpoint|api)\\s*[:=]?\\s*["'\`]?(?:${feature})(?!\\w)` +
    `|(?<!\\w)(?:${feature})["'\`]?\\s+(?:is\\s+)?(?:not supported|unsupported|not implemented)\\b` +
    `|does not support\\s+(?:the\\s+)?(?:${feature})(?!\\w)`, 'iu');
  return rejected.test(details ? string(details.message) : error.message);
}
