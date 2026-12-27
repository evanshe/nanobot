import type { GatewayUsageLedger } from './usage-ledger.ts';
import { FallbackAgentModel } from '../agent/fallback.ts';
import type { AgentModel } from '../agent/runner.ts';
import type { AgentRuntime } from '../agent/loop.ts';
import { OpenAIChatProvider } from '../provider/chat.ts';
import { resolveConfigEnvVars } from '../config/index.ts';
import { settingsProviderConnection } from './settings-provider-metadata.ts';
import type { Configuration } from '../config/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { developmentBoundProviderKeys, developmentModelChainSnapshot, developmentTransportBindings } from './development-model.ts';
import type { DevelopmentChainCandidate, DevelopmentModelBinding, DevelopmentModelChainSnapshot } from './development-model.ts';
/** A bounded explicit transport registry and immutable generation chains; no provider discovery or tool authority. */
export class DevelopmentModelRuntime {
  readonly #usage?: GatewayUsageLedger; readonly binding: DevelopmentModelBinding; readonly #providers: readonly AgentModel[]; readonly #chains = new Map<string, FallbackAgentModel>();
  readonly #responses = new Map<string, OpenAIChatProvider>();
  constructor(binding: DevelopmentModelBinding, provider: AgentModel, additionalProviders: readonly AgentModel[] = [], usage?: GatewayUsageLedger) { this.#usage = usage; if ((binding.additionalBindings?.length ?? 0) !== additionalProviders.length || additionalProviders.length > 31) throw new RangeError('every approved transport requires one owned provider'); this.binding = Object.freeze({ ...binding, ...(binding.additionalBindings ? { additionalBindings: Object.freeze(binding.additionalBindings.map(value => Object.freeze({ ...value }))) } : {}) }); this.#providers = Object.freeze([provider, ...additionalProviders]); }
  snapshot(config: Configuration, options: { metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): DevelopmentModelChainSnapshot { return developmentModelChainSnapshot(config, this.binding, options); }
  boundProviderKeys(config: Configuration, options: { environment?: Readonly<Record<string, string | undefined>> } = {}): readonly string[] { return developmentBoundProviderKeys(config, this.binding, options); }
  async close(): Promise<void> { await Promise.all([...this.#responses.values()].map(provider => provider.close())); }
  resolve(config: Configuration, options: { usageSource?: 'user' | 'system'; metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): AgentRuntime {
    const { candidates, ...snapshot } = this.snapshot(config, options);
    const resolved = resolveConfigEnvVars(config, { ...options.environment }), transports = developmentTransportBindings(this.binding);
    const providerFor = (candidate: DevelopmentChainCandidate): AgentModel => {
      const connection = settingsProviderConnection(resolved, candidate.provider)!;
      const index = transports.findIndex(transport => connection.apiBase?.replace(/\/+$/, '') === transport.providerBase.replace(/\/+$/, '') && connection.apiKey === transport.apiKey);
      if (index < 0) throw new Error('validated transport binding disappeared');
      let provider = this.#providers[index];
      if (candidate.requestApi === 'responses') {
        const key = JSON.stringify([index, candidate.responsesFallback, candidate.responsesReplay]);
        let responses = this.#responses.get(key);
        if (!responses) {
          const transport = transports[index];
          responses = new OpenAIChatProvider({
            apiBase: transport.providerBase, apiKey: transport.apiKey, disableRedirects: true,
            idleTimeoutMs: 120_000, requestTimeoutMs: 120_000,
            responses: { fallbackToChat: candidate.responsesFallback === true, reasoningReplay: candidate.responsesReplay },
          });
          this.#responses.set(key, responses);
        }
        provider = responses;
      }
      return this.#usage ? this.#usage.model(candidate.provider, provider, options.usageSource) : provider;
    };
    let model = providerFor(candidates[0]);
    if (candidates.length > 1 || candidates[0].provider !== 'openai') {
      const chainId = snapshot.runtimeId + ':' + (options.usageSource ?? 'user');
      let chain = this.#chains.get(chainId);
      if (!chain) {
        chain = new FallbackAgentModel(candidates.map(candidate => ({ ...candidate, model: providerFor(candidate) })), { attributeSources: true });
        if (this.#chains.size >= 128) this.#chains.delete(this.#chains.keys().next().value!);
      } else this.#chains.delete(chainId);
      this.#chains.set(chainId, chain);
      model = chain;
    }
    return Object.freeze({ ...snapshot, model });
  }
}
