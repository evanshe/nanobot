import type { GatewayUsageLedger } from './usage-ledger.ts';
import { FallbackAgentModel } from '../agent/fallback.ts';
import type { AgentModel } from '../agent/runner.ts';
import type { AgentRuntime } from '../agent/loop.ts';
import { OpenAIChatProvider } from '../provider/chat.ts';
import type { Configuration } from '../config/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { developmentBoundProviderKeys, developmentModelChainSnapshot, developmentModelPlan } from './development-model.ts';
import type { DevelopmentChainCandidate, DevelopmentModelBinding, DevelopmentModelChainSnapshot } from './development-model.ts';
/** A bounded explicit transport registry and immutable generation chains; no provider discovery or tool authority. */
export class DevelopmentModelRuntime {
  readonly #usage?: GatewayUsageLedger; readonly binding: DevelopmentModelBinding; readonly #providers: readonly AgentModel[]; readonly #chains = new Map<string, FallbackAgentModel>();
  readonly #variants = new Map<string, { provider: OpenAIChatProvider; calls: number }>();
  readonly #draining = new Set<Promise<void>>();
  #closed = false;
  constructor(binding: DevelopmentModelBinding, provider: AgentModel, additionalProviders: readonly AgentModel[] = [], usage?: GatewayUsageLedger) { this.#usage = usage; if ((binding.additionalBindings?.length ?? 0) !== additionalProviders.length || additionalProviders.length > 31) throw new RangeError('every approved transport requires one owned provider'); this.binding = Object.freeze({ ...binding, ...(binding.additionalBindings ? { additionalBindings: Object.freeze(binding.additionalBindings.map(value => Object.freeze({ ...value }))) } : {}) }); this.#providers = Object.freeze([provider, ...additionalProviders]); }
  snapshot(config: Configuration, options: { metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): DevelopmentModelChainSnapshot { return developmentModelChainSnapshot(config, this.binding, options); }
  boundProviderKeys(config: Configuration, options: { environment?: Readonly<Record<string, string | undefined>> } = {}): readonly string[] { return developmentBoundProviderKeys(config, this.binding, options); }
  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#draining, ...[...this.#variants.values()].map(({ provider }) => provider.close())]);
    this.#variants.clear();
  }
  #prune(): void {
    for (const [key, entry] of this.#variants) {
      if (this.#variants.size <= 128) break;
      if (entry.calls) continue;
      this.#variants.delete(key);
      const task = entry.provider.close();
      this.#draining.add(task);
      void task.finally(() => this.#draining.delete(task)).catch(() => {});
    }
  }
  resolve(config: Configuration, options: { usageSource?: 'user' | 'system'; metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): AgentRuntime {
    const { snapshot: { candidates, ...snapshot }, wire } = developmentModelPlan(config, this.binding, options);
    const providerFor = (candidate: DevelopmentChainCandidate, index: number): AgentModel => {
      const { transport, options: adapterOptions, key } = wire[index];
      const provider: AgentModel = adapterOptions && key ? {
        chatStream: async (request, callbacks, signal) => {
          if (this.#closed) throw new Error('model runtime is closed');
          const entry = this.#variants.get(key) ?? { provider: new OpenAIChatProvider(adapterOptions), calls: 0 };
          this.#variants.delete(key);
          this.#variants.set(key, entry);
          entry.calls++;
          this.#prune();
          try {
            return await entry.provider.chatStream({ ...request, model: request.model ?? candidate.modelName }, callbacks, signal);
          } finally { entry.calls--; this.#prune(); }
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
    return Object.freeze({ ...snapshot, model });
  }
}
