import { anthropicBody, consumeAnthropic, parseAnthropic } from './anthropic.ts';
import { bedrockBody, bedrockEvents, consumeBedrock, parseBedrock } from './bedrock.ts';
import { isLocalChatEndpoint } from './endpoint.ts';
import { ChatTransportError, chatFailure, resolveChatIdleTimeoutMs } from './errors.ts';
import type { ChatErrorMetadata } from './errors.ts';
import { ChatToolAccumulator, chatUsage, mergeProviderUsage, parseChatToolCalls, replayChatArguments } from './values.ts';
import type { ChatToolCall, ChatToolDelta, ChatUsage } from './values.ts';
import { ProviderProxy } from './proxy.ts';
import { ResponsesWebSocketPool } from './responses-websocket.ts';
import { captureResponsesState, prepareResponsesCompaction, responsesContinuation } from './responses-state.ts';
import type { ProviderConversationState, ResponsesCapture } from './responses-state.ts';
import { consumeResponses, IncompleteXaiSearch, managedHostedSearch, parseResponses, responsesBody, responsesCompactionFeatures, unsupportedResponses } from './responses.ts';
import { compatibleToolId, configureChatBody, prepareCompatibleMessage, providerModelKey } from './chat-compatibility.ts';
import type { ChatCompatibility } from './chat-compatibility.ts';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';

export type ChatRequest = {
  messages: readonly ConfigObject[]; model?: string; max_tokens?: number; temperature?: number;
  reasoning_effort?: string; sessionKey?: string; skipHostedSearchRecovery?: boolean; providerState?: ProviderConversationState; contextWindowTokens?: number; tools?: readonly ConfigObject[]; tool_choice?: string | ConfigObject;
};
export type ChatResponse = Partial<ChatErrorMetadata> & { request_count?: number; successful_preparations?: number; providerState?: ProviderConversationState; thinking_blocks?: ConfigObject[]; is_fallback?: boolean; primary_error_kind?: string; content: string | null; reasoning_content: string | null; finish_reason: string; tool_calls: ChatToolCall[]; usage: ChatUsage | null };
export type ChatCallbacks = { onStreamRecover?: () => void | Promise<void>; onContentDelta?: (text: string, signal: AbortSignal) => void | Promise<void>; onThinkingDelta?: (text: string, signal: AbortSignal) => void | Promise<void>; onToolCallDelta?: (delta: ChatToolDelta, signal: AbortSignal) => void | Promise<void> };
export type ChatProviderOptions = {
  apiBase: string; apiKey?: string; proxy?: string; defaultModel?: string; extraHeaders?: Record<string, string>;
  extraBody?: ConfigObject; extraQuery?: Record<string, string>; idleTimeoutMs?: number; requestTimeoutMs?: number;
  errorSecrets?: readonly string[]; disableRedirects?: boolean; responsesOwner?: string; nativeCompaction?: boolean; responses?: { fallbackToChat: boolean; reasoningReplay?: 'plaintext' | 'encrypted'; reasoningNone?: boolean };
  modelPrefix?: boolean | string[]; compatibility?: ChatCompatibility; azure?: boolean;
  oauth?: 'openai_codex' | 'github_copilot' | 'xai_grok'; automaticAccountApi?: boolean; codexFastMode?: boolean | 'ultrafast';
  openCodeAffinity?: boolean; native?: 'anthropic' | 'bedrock'; reasoningOwner?: string;


};
type ModelAttempts = { count: number; successfulPreparations: number; usage: ChatUsage | null };

function scrub(value: Json): Json {
  if (typeof value === 'string') return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, '');
  if (Array.isArray(value)) return value.map(scrub);
  if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrub(item)]));
  return value;
}
const allowed = new Set(['role', 'content', 'tool_calls', 'tool_call_id', 'name', 'reasoning_content', 'extra_content']);
function messagesForWire(messages: readonly ConfigObject[], model = '', compatibility?: ChatCompatibility, enforceAlternation = true): ConfigObject[] {
  const cleaned = messages.map(raw => {
    const msg: ConfigObject = Object.fromEntries(Object.entries(raw).filter(([key]) => allowed.has(key)));
    let content = msg.content;
    if (content === '') content = msg.role === 'assistant' && msg.tool_calls ? null : '(empty)';
    else if (Array.isArray(content)) {
      const blocks = content.filter(block => !object(block) || !['text', 'input_text', 'output_text'].includes(String(block.type)) || Boolean(block.text)).map(block => object(block) ? Object.fromEntries(Object.entries(block).filter(([key]) => key !== '_meta')) : block);
      if (blocks.length !== content.length || content.some(block => object(block) && '_meta' in block)) content = blocks.length ? blocks : msg.role === 'assistant' && msg.tool_calls ? null : '(empty)';
    } else if (object(content)) content = [content];
    if (content !== undefined) msg.content = content;
    if (msg.role === 'assistant' && !('content' in msg)) msg.content = null;
    const result = scrub(msg) as ConfigObject;
    prepareCompatibleMessage(result, model, compatibility);
    return result;
  });
  if (!enforceAlternation) return cleaned;
  const merged: ConfigObject[] = [];
  const blocks = (content: Json): Json[] => typeof content === 'string' ? content ? [{ type: 'text', text: content }] : [] : Array.isArray(content) ? content : [];
  for (const msg of cleaned) {
    const previous = merged.at(-1), role = msg.role;
    if (previous && previous.role === role && (role === 'user' || role === 'assistant')) {
      if (role === 'assistant' && msg.tool_calls) { merged[merged.length - 1] = msg; continue; }
      if (role === 'assistant' && previous.tool_calls) continue;
      const a = previous.content || '', b = msg.content || '';
      if (typeof a === 'string' && typeof b === 'string') previous.content = `${a}\n\n${b}`.trim();
      else merged[merged.length - 1] = role === 'user' ? { ...msg, content: [...blocks(a), ...blocks(b)] } : msg;
    } else merged.push(msg);
  }
  let last: ConfigObject | undefined;
  while (merged.at(-1)?.role === 'assistant') last = merged.pop();
  if (merged.length && last && !merged.some(msg => msg.role === 'user' || msg.role === 'tool')) merged.push({ ...last, role: 'user' });
  const first = merged.findIndex(msg => msg.role !== 'system');
  if (first >= 0 && merged[first].role === 'assistant' && !merged[first].tool_calls) merged.splice(first, 0, { role: 'user', content: '(conversation continued)' });
  const pending = new Map<string, string[]>();
  for (const message of merged) {
    if (Array.isArray(message.tool_calls)) {
      const used = new Set<string>();
      message.tool_calls = message.tool_calls.map((raw, index) => {
        if (!object(raw)) return raw;
        const call = { ...raw }; let identifier = typeof call.id === 'string' ? call.id : '';
        if (identifier && compatibility?.name === 'mistral') {
          identifier = compatibleToolId(identifier);
          let salt = 1;
          while (used.has(identifier)) identifier = compatibleToolId(`${raw.id}:${index}:${salt++}`);
        } else {
          while (!identifier || used.has(identifier)) identifier = randomUUID().replaceAll('-', '').slice(0, 9);
        }
        used.add(identifier); call.id = identifier;
        if (typeof raw.id === 'string' && raw.id) pending.set(raw.id, [...pending.get(raw.id) ?? [], identifier]);
        if (object(call.function)) call.function = { ...call.function, arguments: replayChatArguments(call.function.arguments) };
        return call;
      });
    }
    if (typeof message.tool_call_id === 'string') {
      const queue = pending.get(message.tool_call_id); if (queue?.length) message.tool_call_id = queue.shift()!;
      else if (compatibility?.name === 'mistral') message.tool_call_id = compatibleToolId(message.tool_call_id);
    }
  }
  return merged;
}
export function chatText(value: Json | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(block => typeof block === 'string' ? block : object(block) && block.type !== 'thinking' && typeof block.text === 'string' ? block.text : '').join('') || null;
  return String(value);
}
function thinking(value: Json | undefined): string | null {
  return Array.isArray(value) ? value.filter(object).filter(block => block.type === 'thinking').map(block => chatText(block.thinking) ?? '').join('') || null : null;
}
function mergeBody(base: ConfigObject, extra: ConfigObject): ConfigObject {
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(extra)) out[key] = key === 'tools' && Array.isArray(out[key]) && Array.isArray(value) ? [...out[key], ...value] : object(out[key]) && object(value) ? mergeBody(out[key], value) : structuredClone(value);
  return out;
}
function affinityKey(session: string): string {
  return createHash('sha256').update(session).digest('hex');
}
export class OpenAIChatProvider {
  readonly #options: ChatProviderOptions;
  readonly #affinity = randomUUID().replaceAll('-', '');
  readonly #controllers = new Set<AbortController>();
  readonly #pending = new Set<Promise<unknown>>();
  #closed = false;
  #compactionDisabled = false;
  readonly #websocket?: ResponsesWebSocketPool;
  readonly #proxy?: ProviderProxy;
  readonly #responsesFailures = new Map<string, { count: number; at: number; probing: boolean }>();

  constructor(options: ChatProviderOptions) {
    for (const value of [options.idleTimeoutMs, options.requestTimeoutMs]) if (value !== undefined && (!Number.isFinite(value) || value <= 0)) throw new RangeError('Provider timeouts must be positive finite milliseconds');
    this.#options = structuredClone(options);
    if (options.proxy) this.#proxy = new ProviderProxy(options.proxy);
    if (options.oauth === 'openai_codex') this.#websocket = new ResponsesWebSocketPool(this.#proxy);
  }
  #track<T>(task: Promise<T>): Promise<T> {
    this.#pending.add(task); void task.finally(() => this.#pending.delete(task)).catch(() => {}); return task;
  }
  async #step<T>(task: Promise<T>, controller: AbortController, timeoutMs = 0): Promise<T> {
    const signal = controller.signal; if (signal.aborted) { void task.catch(() => {}); signal.throwIfAborted(); }
    let timer: ReturnType<typeof setTimeout> | undefined, abort!: () => void;
    const interrupted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason); signal.addEventListener('abort', abort, { once: true });
      if (timeoutMs) timer = setTimeout(() => controller.abort(new ChatTransportError('Model stream/request stalled', { kind: 'timeout' })), timeoutMs);
    });
    try { return await Promise.race([task, interrupted]); } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
  }
  #operate(task: (controller: AbortController, attempts: ModelAttempts) => Promise<ChatResponse>, signal?: AbortSignal): Promise<ChatResponse> {
    if (this.#closed) return Promise.reject(new Error('Chat provider is closed'));
    const controller = new AbortController();
    const abort = () => controller.abort(signal!.reason); signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
    this.#controllers.add(controller);
    const attempts: ModelAttempts = { count: 0, successfulPreparations: 0, usage: null };
    const account = (response: ChatResponse): ChatResponse => {
      if (attempts.count <= 1 && !attempts.usage) return response;
      const usage = mergeProviderUsage(attempts.usage, response.usage);
      return { ...response, request_count: attempts.count, ...(attempts.successfulPreparations ? { successful_preparations: attempts.successfulPreparations } : {}), usage: usage ? { ...usage, request_count: attempts.count } : null };
    };
    return this.#track((async () => {
      try { controller.signal.throwIfAborted(); return account(await task(controller, attempts)); }
      catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (this.#closed) throw controller.signal.reason;
        const privateValues = (fields: Record<string, string> | undefined) => Object.entries(fields ?? {}).filter(([name]) => /authorization|api[-_]?key|token|cookie|secret/i.test(name)).map(([, value]) => value);
        const secrets = [this.#options.apiKey ?? '', ...this.#options.errorSecrets ?? [], ...privateValues(this.#options.extraHeaders), ...privateValues(this.#options.extraQuery)];
        if (controller.signal.reason instanceof ChatTransportError) return account(chatFailure(controller.signal.reason, secrets));
        return account(chatFailure(error instanceof TypeError && /fetch failed|terminated/.test(error.message) ? new ChatTransportError(error.message, { kind: 'connection' }) : error, secrets));
      } finally { signal?.removeEventListener('abort', abort); this.#controllers.delete(controller); controller.abort(); }
    })());
  }
  async #emit<T>(callback: ((value: T, signal: AbortSignal) => void | Promise<void>) | undefined, value: T, controller: AbortController): Promise<void> {
    if (!callback) return;
    try { await this.#step(this.#track(Promise.resolve().then(() => callback(value, controller.signal))), controller); }
    catch (error) { if (controller.signal.aborted) throw controller.signal.reason; throw new ChatTransportError(error instanceof Error ? error.message : String(error), { kind: 'callback', shouldRetry: false }); }
  }
  async close(): Promise<void> {
    this.#closed = true; for (const controller of this.#controllers) controller.abort(new DOMException('Chat provider closed', 'AbortError'));
    this.#websocket?.close();
    this.#proxy?.close();
    await Promise.allSettled([...this.#pending]);
  }
  #model(request: ChatRequest): string {
    const model = request.model || this.#options.defaultModel || 'gpt-4o', prefix = this.#options.modelPrefix, slash = model.indexOf('/');
    if (slash < 0) return model;
    if (prefix === true) return model.split('/').at(-1)!;
    return Array.isArray(prefix) && prefix.some(name => providerModelKey(name) === providerModelKey(model.slice(0, slash))) ? model.slice(slash + 1) : model;
  }
  #temperature(model: string, effort: string | undefined): boolean {
    const lower = model.toLowerCase();
    if (this.#options.compatibility?.kimi3Models.includes(lower.split('/').at(-1)!)) return false;
    if (this.#options.azure && effort && effort.toLowerCase() !== 'none') return false;
    if (!this.#options.azure && lower.includes('gpt-6')) return effort?.toLowerCase() === 'none';
    return !['gpt-5', 'o1', 'o3', 'o4'].some(token => lower.includes(token));
  }
  #body(request: ChatRequest): ConfigObject {
    const model = this.#model(request), lower = model.toLowerCase(), slug = lower.split('/').at(-1)!;
    const compatibility = this.#options.compatibility;
    const body: ConfigObject = { model, messages: messagesForWire(request.messages, model, compatibility) };
    if (this.#temperature(model, request.reasoning_effort)) body.temperature = request.temperature ?? 0.7;
    const completion = compatibility?.maxCompletionTokens || compatibility?.kimi3Models.includes(slug) || slug.includes('gpt-5') || /^(?:o1|o3|o4)(?:$|[-.])/.test(slug);
    body[completion ? 'max_completion_tokens' : 'max_tokens'] = Math.max(1, request.max_tokens ?? 4096);
    if (request.reasoning_effort && request.reasoning_effort.toLowerCase() !== 'none') body.reasoning_effort = request.reasoning_effort;
    if (request.tools?.length) { body.tools = structuredClone([...request.tools]); body.tool_choice = request.tool_choice || 'auto'; }
    if (compatibility) configureChatBody(body, model, request.reasoning_effort, compatibility);
    return mergeBody(body, this.#options.extraBody ?? {});
  }
  #request(request: ChatRequest, stream: boolean, signal: AbortSignal): Promise<Response> {
    const body = this.#body(request); if (stream) { body.stream = true; body.stream_options = { include_usage: true }; }
    if (stream && request.tools?.length && this.#options.compatibility?.name === 'zhipu') body.tool_stream = true;
    return this.#post('chat/completions', body, signal, request.sessionKey);
  }
  #url(path: string): URL {
    const base = this.#options.apiBase.replace(/\/+$/u, '');
    const url = new URL(`${this.#options.native === 'anthropic' ? base.replace(/\/v1$/u, '') : base}/${path}`);
    for (const [key, value] of Object.entries(this.#options.extraQuery ?? {})) url.searchParams.set(key, value);
    return url;
  }
  #headers(path: string, body: ConfigObject, sessionKey?: string): Headers {
    const headers = new Headers({ 'content-type': 'application/json', authorization: `Bearer ${this.#options.apiKey || 'no-key'}`, 'x-session-affinity': this.#affinity });
    if (this.#options.native === 'anthropic') {
      headers.delete('authorization');
      headers.set('x-api-key', this.#options.apiKey || 'no-key');
      headers.set('anthropic-version', '2023-06-01');
    }
    if (this.#options.native === 'bedrock') {
      headers.set('accept', path.endsWith('/converse-stream') ? 'application/vnd.amazon.eventstream' : 'application/json');
      headers.delete('x-session-affinity');
    }
    if (this.#options.oauth === 'openai_codex' && sessionKey) headers.set('session-id', affinityKey(sessionKey));
    if (this.#options.oauth === 'xai_grok') {
      const conversation = randomUUID();
      headers.set('x-grok-model-override', String(body.model));
      headers.set('x-grok-conv-id', conversation);
      headers.set('x-grok-session-id', conversation);
      headers.set('x-grok-req-id', randomUUID());
      headers.set('x-grok-agent-id', randomUUID());
    }
    if (this.#options.openCodeAffinity) headers.set('x-opencode-session', sessionKey ? createHash('sha256').update(sessionKey).digest('hex') : this.#affinity);
    for (const [name, value] of Object.entries(this.#options.extraHeaders ?? {})) headers.set(name, value);
    return headers;
  }
  async #post(path: string, body: ConfigObject, signal: AbortSignal, sessionKey?: string): Promise<Response> {
    const url = this.#url(path), headers = this.#headers(path, body, sessionKey);
    const options = { method: 'POST' as const, headers, body: JSON.stringify(body), signal };
    const response = await (this.#proxy?.fetch(url, options) ?? fetch(url, { ...options, redirect: this.#options.disableRedirects || isLocalChatEndpoint(this.#options.apiBase) ? 'manual' : 'follow' }));
    if (!response.ok) {
      const detail = await providerErrorBody(response);
      let payload: unknown; try { payload = JSON.parse(detail); } catch { payload = null; }
      const fields = object(payload) && object(payload.error) ? payload.error : payload;
      const message = object(fields)
        ? typeof fields.message === 'string' ? fields.message : typeof fields.error === 'string' ? fields.error : ''
        : detail;
      throw new ChatTransportError(`HTTP ${response.status}${message ? ': ' + message : ''}`, { status: response.status, headers: response.headers, ...(object(payload) ? { payload } : {}) });
    }
    return response;
  }
  chat(request: ChatRequest, signal?: AbortSignal): Promise<ChatResponse> {
    return this.#operate((controller, attempts) => this.#select(request, undefined, controller, attempts), signal);
  }
  #requestTimeout(): number {
    const value = Number(process.env.NANOBOT_OPENAI_COMPAT_TIMEOUT_S);
    return this.#options.requestTimeoutMs ?? (Number.isFinite(value) && value > 0 ? value * 1000 : 120_000);
  }
  async #chat(request: ChatRequest, controller: AbortController): Promise<ChatResponse> {
    const timeout = this.#requestTimeout();
    const response = await this.#step(this.#request(request, false, controller.signal), controller, timeout), payload: unknown = await this.#step(response.json(), controller, timeout);
    if (!object(payload)) throw new TypeError('Chat response must be an object');
    const choices = Array.isArray(payload.choices) ? payload.choices.filter(object) : [], first = choices[0], message = first && object(first.message) ? first.message : {};
    if (!choices.length) {
      const text = chatText(payload.content || payload.output_text);
      if (text !== null) return { content: text, reasoning_content: chatText(payload.reasoning_content), finish_reason: String(payload.finish_reason || 'stop'), tool_calls: [], usage: chatUsage(payload) };
      const failure = chatFailure(new ChatTransportError('API returned empty choices', { kind: 'empty' })); failure.content = 'Error: API returned empty choices.'; return failure;
    }
    let content = chatText(message.content), reason = chatText(message.reasoning_content ?? message.reasoning), finish = typeof first?.finish_reason === 'string' ? first.finish_reason : 'stop';
    const calls: Json[] = [];
    for (const choice of choices) {
      const msg = object(choice.message) ? choice.message : {};
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) { calls.push(...msg.tool_calls); if (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'stop') finish = choice.finish_reason; }
      content ||= chatText(msg.content); reason ??= chatText(msg.reasoning_content);
    }
    if (!content && this.#options.compatibility?.reasoningAsContent) { content = reason; reason = null; }
    return { content, reasoning_content: reason, finish_reason: finish, tool_calls: parseChatToolCalls(calls), usage: chatUsage(payload) };
  }
  chatStream(request: ChatRequest, callbacks: ChatCallbacks = {}, signal?: AbortSignal): Promise<ChatResponse> {
    return this.#operate((controller, attempts) => this.#select(request, callbacks, controller, attempts), signal);
  }
  async #select(request: ChatRequest, callbacks: ChatCallbacks | undefined, controller: AbortController, attempts: ModelAttempts): Promise<ChatResponse> {
    if (this.#options.native) return this.#native(this.#options.native, request, callbacks, controller);
    const chat = () => { attempts.count++; return callbacks ? this.#stream(request, callbacks, controller) : this.#chat(request, controller); };
    const options = this.#options.responses;
    if (!options) return chat();
    const model = this.#model(request), key = JSON.stringify([model.toLowerCase(), request.reasoning_effort?.toLowerCase() ?? '']);
    const failure = this.#responsesFailures.get(key);
    if (options.fallbackToChat && failure && failure.count >= 3 && (failure.probing || performance.now() - failure.at < 300_000)) return chat();
    if (failure) failure.probing = true;
    try {
      const result = await this.#responses(request, model, options, callbacks, controller, attempts);
      this.#responsesFailures.delete(key);
      return result;
    } catch (error) {
      if (!options.fallbackToChat || !unsupportedResponses(error)) throw error;
      if (this.#responsesFailures.size >= 128 && !this.#responsesFailures.has(key)) this.#responsesFailures.delete(this.#responsesFailures.keys().next().value!);
      this.#responsesFailures.set(key, { count: (this.#responsesFailures.get(key)?.count ?? 0) + 1, at: performance.now(), probing: false });
      return chat();
    } finally {
      if (failure) failure.probing = false;
    }
  }
  async #native(protocol: 'anthropic' | 'bedrock', request: ChatRequest, callbacks: ChatCallbacks | undefined, controller: AbortController): Promise<ChatResponse> {
    const model = this.#model(request), owner = this.#options.reasoningOwner, extra = this.#options.extraBody ?? {};
    const timeout = callbacks ? this.#options.idleTimeoutMs ?? resolveChatIdleTimeoutMs() : this.#requestTimeout();
    if (!model || model === '.' || model === '..') throw new ChatTransportError('Invalid native model identifier', { kind: 'invalid_request', shouldRetry: false });
    const path = protocol === 'anthropic' ? 'v1/messages' : `model/${encodeURIComponent(model)}/converse${callbacks ? '-stream' : ''}`;
    const body = protocol === 'anthropic' ? { ...anthropicBody(request, model, owner), ...structuredClone(extra), stream: Boolean(callbacks) } : bedrockBody(request, model, extra, owner);
    let response: Response;
    try { response = await this.#step(this.#post(path, body, controller.signal), controller, timeout); }
    catch (error) {
      if (!callbacks && protocol === 'anthropic' && error instanceof ChatTransportError && error.status === 400 && /streaming is required/iu.test(error.message)) {
        const result = await this.#native(protocol, request, {}, controller);
        return { ...result, request_count: 2, usage: result.usage ? { ...result.usage, request_count: 2 } : null };
      }
      throw error;
    }
    if (!callbacks) {
      const payload: unknown = await this.#step(response.json(), controller, timeout);
      if (!object(payload)) throw new TypeError('Native provider response must be an object');
      return protocol === 'anthropic' ? parseAnthropic(payload, owner) : parseBedrock(payload, owner);
    }
    if (!response.body) throw new ChatTransportError('Native provider stream has no body', { kind: 'connection' });
    const iterator = protocol === 'anthropic' ? sseJson(response.body, true) : bedrockEvents(response.body);
    const transport = this;
    async function* events() {
      while (true) {
        const event = await transport.#step(iterator.next(), controller, timeout);
        if (event.done) return;
        yield event.value;
      }
    }
    const consumer = protocol === 'anthropic' ? consumeAnthropic : consumeBedrock;
    try {
      return await consumer(events(), {
        content: text => this.#emit(callbacks?.onContentDelta, text, controller),
        reasoning: text => this.#emit(callbacks?.onThinkingDelta, text, controller),
        tool: delta => this.#emit(callbacks?.onToolCallDelta, delta, controller),
      }, owner);
    } finally { await iterator.return(undefined); }
  }
  async #responses(request: ChatRequest, model: string, options: NonNullable<ChatProviderOptions['responses']>, callbacks: ChatCallbacks | undefined, controller: AbortController, attempts: ModelAttempts): Promise<ChatResponse> {
    const stream = Boolean(callbacks || this.#options.oauth === 'openai_codex' || this.#options.oauth === 'xai_grok');
    const timeout = stream ? this.#options.idleTimeoutMs ?? resolveChatIdleTimeoutMs() : this.#requestTimeout();
    const prepared = responsesBody(request, this.#options.azure ? messagesForWire(request.messages, model, undefined, false) : messagesForWire(request.messages, model, this.#options.compatibility), model, { ...options, temperature: this.#temperature(model, request.reasoning_effort) });
    const account = this.#options.oauth;
    if (account === 'openai_codex' || account === 'xai_grok') {
      prepared.instructions ||= '';
      prepared.include = ['reasoning.encrypted_content'];
      prepared.tool_choice ??= 'auto';
      prepared.parallel_tool_calls = true;
      const effort = request.reasoning_effort;
      prepared.reasoning = effort?.toLowerCase() === 'none' && account === 'openai_codex' ? { effort: 'none' } : { summary: account === 'openai_codex' ? 'auto' : 'concise', ...(effort && effort.toLowerCase() !== 'none' ? { effort } : {}) };
      if (account === 'openai_codex') {
        delete prepared.temperature; delete prepared.max_output_tokens;
        prepared.text = { verbosity: 'medium' };
        if (request.sessionKey) prepared.prompt_cache_key = affinityKey(request.sessionKey);
      } else {
        prepared.stream_tool_calls = true;
        prepared.tools ??= [];
        prepared.temperature = request.temperature ?? 0.7;
      }
    }
    const body = mergeBody(prepared, this.#options.extraBody ?? {});
    if (account === 'openai_codex') {
      if (this.#options.codexFastMode === false) delete body.service_tier;
      else if (this.#options.codexFastMode !== undefined) body.service_tier = this.#options.codexFastMode === true ? 'priority' : 'ultrafast';
    }
    if (account === 'xai_grok' && Array.isArray(body.tools) && body.tools.some(tool => object(tool) && tool.type === 'x_search')) {
      body.tools = body.tools.filter(tool => !object(tool) || tool.type !== 'function' || tool.name !== 'x_search');
      body.max_turns ??= 5;
    }
    const include = this.#options.extraBody?.include;
    if (Array.isArray(prepared.include) && Array.isArray(include)) {
      const values: Json[] = [];
      for (const value of [...prepared.include, ...include]) if (!values.some(existing => isDeepStrictEqual(existing, value))) values.push(value);
      body.include = values;
    }
    managedHostedSearch(body, this.#options.compatibility?.name === 'openai');
    body.stream = stream;
    const maxOutput = Math.max(1, request.max_tokens ?? 4096), context = request.contextWindowTokens;
    const threshold = context && context > 0 ? Math.min(Math.max(1, Math.floor(context * 0.9)), Math.max(1, context - maxOutput)) : undefined;
    if (this.#options.nativeCompaction && !this.#compactionDisabled && threshold && !body.context_management) {
      body.context_management = [{ type: 'compaction', compact_threshold: threshold }];
    }
    const continuation = responsesContinuation(body, request.providerState, this.#options.responsesOwner, request.sessionKey);
    if (continuation.replayed && model.toLowerCase().includes('gpt-5.6')) {
      body.reasoning = { ...(object(body.reasoning) ? body.reasoning : {}), context: 'all_turns' };
    }
    let started = false;
    const handlers = {
      content: (text: string) => this.#emit(callbacks?.onContentDelta, text, controller),
      reasoning: (text: string) => this.#emit(callbacks?.onThinkingDelta, text, controller),
      tool: (delta: ChatToolDelta) => this.#emit(callbacks?.onToolCallDelta, delta, controller),
    };
    const mute = async () => {};
    const post = async (wire: ConfigObject, compacting = false) => {
      const streamHandlers = compacting ? { content: mute, reasoning: mute, tool: mute } : handlers;
      const path = this.#options.azure ? 'openai/v1/responses' : 'responses';
      if (request.sessionKey && this.#websocket) {
        const connected = await this.#websocket.request(this.#url(path).href, this.#headers(path, wire, request.sessionKey), request.sessionKey, wire, streamHandlers, controller.signal, timeout, () => { attempts.count++; });
        if (connected) return connected;
      }
      attempts.count++;
      const response = await this.#step(this.#post(path, wire, controller.signal, request.sessionKey), controller, timeout);
      if (!stream) {
        const payload: unknown = await this.#step(response.json(), controller, timeout);
        if (!object(payload)) throw new TypeError('Responses API response must be an object');
        return { result: parseResponses(payload), capture: { completed: payload, items: new Map() } satisfies ResponsesCapture };
      }
      if (!response.body) throw new ChatTransportError('Responses stream has no body', { kind: 'connection' });
      const capture: ResponsesCapture = { items: new Map() }, iterator = sseJson(response.body, true);
      async function* events(next: () => Promise<IteratorResult<ConfigObject>>) {
        while (true) { const result = await next(); if (result.done) return; if (!compacting) started = true; yield result.value; }
      }
      try {
        const result = await consumeResponses(events(() => this.#step(iterator.next(), controller, timeout)), streamHandlers, capture, account === 'xai_grok');
        return { result, capture };
      } finally { await iterator.return(undefined); }
    };
    if (account === 'openai_codex' && this.#options.nativeCompaction && !this.#compactionDisabled && continuation.replayed && request.providerState && threshold) {
      const compact = prepareResponsesCompaction(body, request.providerState, threshold);
      if (compact) {
        try {
          const result = await post(compact.request, true);
          const resumed = compact.resume(result.capture);
          attempts.usage = mergeProviderUsage(attempts.usage, result.result.usage);
          if (resumed) { body.input = resumed; attempts.successfulPreparations++; }
        } catch (error) {
          controller.signal.throwIfAborted();
          if (unsupportedResponses(error, responsesCompactionFeatures)) {
            this.#compactionDisabled = true;
            delete body.context_management;
          } else if (error instanceof ChatTransportError && error.shouldRetry === false) {
            throw error;
          }
        }
      }
    }
    let complete, retriedSearch = false;
    while (true) {
      started = false;
      try { complete = await post(body); break; }
      catch (error) {
        controller.signal.throwIfAborted();
        if (error instanceof IncompleteXaiSearch) {
          attempts.usage = mergeProviderUsage(attempts.usage, error.usage);
          if (request.skipHostedSearchRecovery || retriedSearch || error.emitted && (callbacks?.onContentDelta || callbacks?.onThinkingDelta) && !callbacks.onStreamRecover) throw error;
          retriedSearch = true;
          await this.#emit(callbacks?.onStreamRecover, undefined, controller);
          continue;
        }
        if (started || error instanceof ChatTransportError && error.shouldRetry === false || !body.context_management || !unsupportedResponses(error, responsesCompactionFeatures)) throw error;
        this.#compactionDisabled = true;
        delete body.context_management;
      }
    }
    const state = captureResponsesState(complete.result, complete.capture, body, continuation.canonical, this.#options.responsesOwner, request.sessionKey);
    if (state) complete.result.providerState = state;
    return complete.result;
  }
  async #stream(request: ChatRequest, callbacks: ChatCallbacks, controller: AbortController): Promise<ChatResponse> {
    const idle = this.#options.idleTimeoutMs ?? resolveChatIdleTimeoutMs();
    const response = await this.#step(this.#request(request, true, controller.signal), controller, idle);
    if (!response.body) throw new Error('Chat stream has no body');
    let content = '', reasoning = '', finish = 'stop', completed = false, usage: ChatUsage | null = null;
    const tools = new ChatToolAccumulator();
    const iterator = sseJson(response.body); let parseError: unknown, primaryError: unknown;
    try { while (true) {
      const next = await this.#step(iterator.next(), controller, idle); if (next.done) break; const payload = next.value;
      const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined;
      if (!object(choice)) { if (!parseError) try { usage = chatUsage(payload) ?? usage; const text = chatText(payload.content || payload.output_text); if (text) content += text; } catch (error) { parseError = error; } continue; }
      if (choice.finish_reason) { finish = String(choice.finish_reason); completed = true; }
      const delta = object(choice.delta) ? choice.delta : {};
      const text = chatText(delta.content), thought = chatText(delta.reasoning_content ?? delta.reasoning) || thinking(delta.content);
      if (text) { await this.#emit(callbacks.onContentDelta, text, controller); content += text; }
      if (thought) { await this.#emit(callbacks.onThinkingDelta, thought, controller); reasoning += thought; }
      for (const [hint, call] of (Array.isArray(delta.tool_calls) ? delta.tool_calls : []).entries()) {
        if (!object(call)) continue; const fn = object(call.function) ? call.function : {}, index = typeof call.index === 'number' ? call.index : hint;
        await this.#emit(callbacks.onToolCallDelta, { index, call_id: String(call.id || ''), name: String(fn.name || ''), arguments_delta: String(fn.arguments || '') }, controller); if (!parseError) try { tools.add(call, index); } catch (error) { parseError = error; }
      }
      if (object(delta.function_call)) {
        const fn = delta.function_call;
        await this.#emit(callbacks.onToolCallDelta, { index: 0, call_id: '', name: String(fn.name || ''), arguments_delta: String(fn.arguments || '') }, controller); if (!parseError) try { tools.add({ function: fn }, 0); } catch (error) { parseError = error; }
      }
      if (!parseError) try { usage = chatUsage(payload) ?? usage; } catch (error) { parseError = error; }
    } } catch (error) { primaryError = error; throw error; } finally {
      try { await iterator.return(undefined); } catch (error) { if (!primaryError) throw new ChatTransportError(String(error), { kind: 'cleanup', shouldRetry: false }); }
    }
    if (!completed) throw new ChatTransportError('Model stream ended before a finish reason was received', { kind: 'connection' });
    if (parseError) throw parseError;
    if (!content && reasoning && this.#options.compatibility?.reasoningAsContent) { content = reasoning; reasoning = ''; }
    return { content: content || null, reasoning_content: reasoning || null, finish_reason: finish, tool_calls: tools.finish(), usage };
  }
}
async function providerErrorBody(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader(), parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(parts).toString('utf8');
      size += chunk.value.length;
      if (size > 64 * 1024) return '';
      parts.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

async function* sseJson(body: ReadableStream<Uint8Array>, responses = false): AsyncGenerator<ConfigObject> {
  const reader = body.getReader(), decoder = new TextDecoder(); let buffer = '', lines: string[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read(); buffer += decoder.decode(value, { stream: !done });
      if (done && responses && (buffer.length || lines.length)) buffer += '\n\n';
      let newline: number;
      while ((newline = buffer.search(/[\r\n]/)) >= 0) {
        if (buffer[newline] === '\r' && newline === buffer.length - 1 && !done) break;
        const line = buffer.slice(0, newline), width = buffer[newline] === '\r' && buffer[newline + 1] === '\n' ? 2 : 1; buffer = buffer.slice(newline + width);
        if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /, ''));
        if (line !== '' || !lines.length) continue;
        const data = lines.join('\n'); lines = [];
        if (data === '[DONE]') { if (responses) continue; return; }
        let parsed: unknown;
        try { parsed = JSON.parse(data); } catch (error) { if (responses) continue; throw error; }
        if (!object(parsed)) { if (responses) continue; throw new TypeError('SSE payload must be an object'); }
        if (responses) { yield parsed; continue; }
        const error = parsed.error;
        // The SDK checks Python truthiness, so empty dicts/lists are not errors.
        const hasError = Array.isArray(error) ? error.length > 0 : object(error) ? Object.keys(error).length > 0 : Boolean(error);
        if (hasError) {
          const message = object(error) && typeof error.message === 'string' && error.message ? error.message : 'An error occurred during streaming';
          let payload: unknown = error; if (typeof error === 'string') try { payload = JSON.parse(error); } catch { /* Plain error text has no structured metadata. */ }
          throw new ChatTransportError(typeof error === 'string' ? error : message, object(payload) ? { payload } : {});
        }
        yield parsed;
      }
      if (done) break;
    }
  } finally { try { await reader.cancel(); } finally { reader.releaseLock(); } }
}
