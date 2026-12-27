import { createHash } from 'node:crypto';
import type { GatewayUsageLedger } from './usage-ledger.ts';
import { FallbackAgentModel } from '../agent/fallback.ts';
import type { AgentModel } from '../agent/runner.ts';
import type { AgentRuntime } from '../agent/loop.ts';
import { ChatTransportError, chatFailure } from '../provider/errors.ts';
import type { ChatCallbacks, ChatProviderOptions, ChatRequest, ChatResponse } from '../provider/chat.ts';
import type { GatewayProviderOAuth } from './provider-oauth.ts';
import { copilotHeaders, xaiHeaders } from './oauth-contract.ts';
import type { OAuthName } from './oauth-contract.ts';
import { mergeProviderUsage } from '../provider/values.ts';
import type { ChatUsage } from '../provider/values.ts';
import { OpenAIChatProvider } from '../provider/chat.ts';
import type { Configuration } from '../config/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { developmentBoundProviderKeys, developmentModelChainSnapshot, developmentModelPlan } from './development-model.ts';
import type { DevelopmentChainCandidate, DevelopmentModelBinding, DevelopmentModelChainSnapshot } from './development-model.ts';
/** A bounded explicit transport registry and immutable generation chains; no provider discovery or tool authority. */
export class DevelopmentModelRuntime {
  readonly #usage?: GatewayUsageLedger; readonly binding: DevelopmentModelBinding; readonly #providers: readonly AgentModel[]; readonly #chains = new Map<string, FallbackAgentModel>();
  readonly #variants = new Map<string, { provider: OpenAIChatProvider; calls: number; detach?: () => void }>();
  readonly #oauth?: GatewayProviderOAuth;
  readonly #draining = new Set<Promise<void>>();
  #closed = false;
  constructor(binding: DevelopmentModelBinding, provider: AgentModel, additionalProviders: readonly AgentModel[] = [], usage?: GatewayUsageLedger, oauth?: GatewayProviderOAuth) { this.#usage = usage; this.#oauth = oauth; if ((binding.additionalBindings?.length ?? 0) !== additionalProviders.length || additionalProviders.length > 31) throw new RangeError('every approved transport requires one owned provider'); this.binding = Object.freeze({ ...binding, ...(binding.additionalBindings ? { additionalBindings: Object.freeze(binding.additionalBindings.map(value => Object.freeze({ ...value }))) } : {}) }); this.#providers = Object.freeze([provider, ...additionalProviders]); }
  snapshot(config: Configuration, options: { metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): DevelopmentModelChainSnapshot { return developmentModelChainSnapshot(config, this.binding, options); }
  boundProviderKeys(config: Configuration, options: { environment?: Readonly<Record<string, string | undefined>> } = {}): readonly string[] { return developmentBoundProviderKeys(config, this.binding, options); }
  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#draining, ...[...this.#variants.values()].map(({ provider, detach }) => { detach?.(); return provider.close(); })]);
    this.#variants.clear();
  }
  #retire(key: string): void {
    const entry = this.#variants.get(key);
    if (!entry) return;
    this.#variants.delete(key);
    entry.detach?.();
    const task = entry.provider.close();
    this.#draining.add(task);
    void task.finally(() => this.#draining.delete(task)).catch(() => {});
  }
  #prune(): void {
    for (const [key, entry] of this.#variants) {
      if (this.#variants.size <= 128) break;
      if (!entry.calls) this.#retire(key);
    }
  }
  async #invoke(key: string, adapterOptions: ChatProviderOptions, request: ChatRequest, callbacks: ChatCallbacks | undefined, signal?: AbortSignal, lease?: AbortSignal): Promise<ChatResponse> {
    if (this.#closed) throw new Error('model runtime is closed');
    lease?.throwIfAborted();
    let entry = this.#variants.get(key);
    if (!entry) {
      const retire = () => this.#retire(key);
      if (lease) lease.addEventListener('abort', retire, { once: true });
      entry = { provider: new OpenAIChatProvider(adapterOptions), calls: 0, ...(lease ? { detach: () => lease.removeEventListener('abort', retire) } : {}) };
    }
    this.#variants.delete(key);
    this.#variants.set(key, entry);
    entry.calls++;
    this.#prune();
    try { return await entry.provider.chatStream(request, callbacks, lease ? AbortSignal.any(signal ? [signal, lease] : [lease]) : signal); }
    finally { entry.calls--; this.#prune(); }
  }
  async #accountCall(provider: OAuthName, key: string, options: ChatProviderOptions, request: ChatRequest, callbacks: ChatCallbacks | undefined, signal?: AbortSignal): Promise<ChatResponse> {
    const oauth = this.#oauth;
    if (!oauth?.has(provider)) return chatFailure(new ChatTransportError('Provider account owner is unavailable.', { kind: 'oauth_auth_required', shouldRetry: false }));
    let visible = false;
    const wrapped: ChatCallbacks | undefined = callbacks ? {
      ...callbacks,
      onContentDelta: (text, active) => { visible = true; return callbacks.onContentDelta?.(text, active); },
      onThinkingDelta: (text, active) => { visible = true; return callbacks.onThinkingDelta?.(text, active); },
      onToolCallDelta: (delta, active) => { visible = true; return callbacks.onToolCallDelta?.(delta, active); },
    } : undefined;
    let priorCount = 0, priorSuccesses = 0, priorUsage: ChatUsage | null = null;
    const withPriorUsage = (response: ChatResponse, attempted: boolean): ChatResponse => {
      if (!priorCount) return response;
      const count = priorCount + (attempted ? response.request_count ?? 1 : 0);
      const usage = mergeProviderUsage(priorUsage, response.usage);
      const preparations = priorSuccesses + (response.successful_preparations ?? 0);
      return { ...response, request_count: count, ...(preparations ? { successful_preparations: preparations } : {}), usage: usage ? { ...usage, request_count: count } : null };
    };
    try {
      let previous: string | undefined;
      for (let attempt = 0; ; attempt++) {
        const { token, generation, signal: lease } = await oauth.credential(provider, signal, previous, options.proxy);
        if (provider === 'openai_codex' && !token.account_id) throw new ChatTransportError('Codex sign-in has no account identity.', { status: 401, kind: 'oauth_auth_required', shouldRetry: false });
        const headers: Record<string, string> = provider === 'github_copilot' ? copilotHeaders : provider === 'openai_codex' ? {
          'chatgpt-account-id': token.account_id!, 'openai-beta': 'responses=experimental',
          originator: 'nanobot', 'user-agent': 'nanobot (typescript)', accept: 'text/event-stream',
        } : {
          ...xaiHeaders, 'x-xai-token-auth': 'xai-grok-cli', 'x-authenticateresponse': 'authenticate-response',
          'x-grok-client-identifier': 'nanobot', 'x-grok-client-mode': 'headless', accept: 'text/event-stream',
        };
        const adapter = { ...options, apiKey: token.access, errorSecrets: [token.refresh ?? '', token.account_id ?? ''], extraHeaders: headers };
        const catalogApi = provider === 'github_copilot' && options.automaticAccountApi && request.model ? oauth.copilotModelApi(request.model, options.responses ? 'responses' : 'chat_completions') : undefined;
        if (catalogApi) adapter.responses = catalogApi.api === 'responses' ? { fallbackToChat: catalogApi.fallbackToChat, reasoningReplay: 'encrypted' } : undefined;
        if (adapter.responses) adapter.responsesOwner = createHash('sha256').update(key + ':' + token.binding).digest('hex');
        const id = key + ':' + generation + ':' + createHash('sha256').update(JSON.stringify([token.access, token.refresh, adapter.responses])).digest('hex');
        const input = provider === 'xai_grok' && priorCount > 1 ? { ...request, skipHostedSearchRecovery: true } : request;
        const response = await this.#invoke(id, adapter, input, wrapped, signal, lease);
        if (attempt || visible || response.error_status_code !== 401) return withPriorUsage(response, true);
        priorCount = response.request_count ?? 1;
        priorSuccesses = response.successful_preparations ?? 0;
        priorUsage = response.usage;
        previous = token.access;
      }
    } catch (error) {
      signal?.throwIfAborted();
      return withPriorUsage(chatFailure(error instanceof ChatTransportError ? error : new ChatTransportError('Provider account request failed.', { kind: 'oauth_auth_required', shouldRetry: false })), false);
    }
  }
  resolve(config: Configuration, options: { usageSource?: 'user' | 'system' | 'dream'; metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): AgentRuntime {
    const { snapshot: { candidates, ...snapshot }, wire } = developmentModelPlan(config, this.binding, options);
    const providerFor = (candidate: DevelopmentChainCandidate, index: number): AgentModel => {
      const { transport, options: adapterOptions, key, oauth } = wire[index];
      const provider: AgentModel = adapterOptions && key ? {
        chatStream: (request, callbacks, signal) => {
          const input = { ...request, model: request.model ?? candidate.modelName };
          return oauth ? this.#accountCall(oauth, key, adapterOptions, input, callbacks, signal) : this.#invoke(key, adapterOptions, input, callbacks, signal);
        },
      } : this.#providers[transport];
      return this.#usage ? this.#usage.model(candidate.provider, provider, options.usageSource) : provider;
    };
    let model = providerFor(candidates[0], 0);
    if (candidates.length > 1 || candidates[0].provider !== 'openai') {
      const chainId = snapshot.runtimeId + ':' + (options.usageSource ?? 'user');
      let chain = this.#chains.get(chainId);
      if (!chain) {
        chain = new FallbackAgentModel(candidates.map((candidate, index) => ({ ...candidate, model: providerFor(candidate, index) })), { attributeSources: true });
        if (this.#chains.size >= 128) this.#chains.delete(this.#chains.keys().next().value!);
      } else this.#chains.delete(chainId);
      this.#chains.set(chainId, chain);
      model = chain;
    }
    return Object.freeze({ ...snapshot, model, providerStateEnabled: wire.some(plan => plan.options?.responses || plan.options?.automaticAccountApi) });
  }
}
