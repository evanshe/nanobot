import type { GatewayUsageLedger } from './usage-ledger.ts';
import { FallbackAgentModel } from '../agent/fallback.ts';
import type { AgentModel } from '../agent/runner.ts';
import type { AgentRuntime } from '../agent/loop.ts';
import { resolveConfigEnvVars } from '../config/index.ts';
import { settingsProviderConnection } from './settings-provider-metadata.ts';
import type { Configuration } from '../config/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { developmentBoundProviderKeys, developmentModelChainSnapshot, developmentTransportBindings } from './development-model.ts';
import type { DevelopmentModelBinding, DevelopmentModelChainSnapshot } from './development-model.ts';
/** A bounded explicit transport registry and immutable generation chains; no provider discovery or tool authority. */
export class DevelopmentModelRuntime {
  readonly #usage?: GatewayUsageLedger; readonly binding: DevelopmentModelBinding; readonly #providers: readonly AgentModel[]; readonly #chains = new Map<string, FallbackAgentModel>();
  constructor(binding: DevelopmentModelBinding, provider: AgentModel, additionalProviders: readonly AgentModel[] = [], usage?: GatewayUsageLedger) { this.#usage = usage; if ((binding.additionalBindings?.length ?? 0) !== additionalProviders.length || additionalProviders.length > 31) throw new RangeError('every approved transport requires one owned provider'); this.binding = Object.freeze({ ...binding, ...(binding.additionalBindings ? { additionalBindings: Object.freeze(binding.additionalBindings.map(value => Object.freeze({ ...value }))) } : {}) }); this.#providers = Object.freeze([provider, ...additionalProviders]); }
  snapshot(config: Configuration, options: { metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): DevelopmentModelChainSnapshot { return developmentModelChainSnapshot(config, this.binding, options); }
  boundProviderKeys(config: Configuration, options: { environment?: Readonly<Record<string, string | undefined>> } = {}): readonly string[] { return developmentBoundProviderKeys(config, this.binding, options); }
  resolve(config: Configuration, options: { usageSource?: 'user' | 'system'; metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): AgentRuntime {
    const { candidates, ...snapshot } = this.snapshot(config, options), resolved = resolveConfigEnvVars(config, { ...options.environment }), transports = developmentTransportBindings(this.binding); const providerFor = (name: string) => { const connection = settingsProviderConnection(resolved, name)!, index = transports.findIndex(transport => connection.apiBase?.replace(/\/+$/, '') === transport.providerBase.replace(/\/+$/, '') && connection.apiKey === transport.apiKey); if (index < 0) throw new Error('validated transport binding disappeared'); const provider = this.#providers[index]; return this.#usage ? this.#usage.model(name, provider, options.usageSource) : provider; }; let model: AgentModel = providerFor(candidates[0].provider);
    if (candidates.length > 1 || candidates[0].provider !== 'openai') { const chainId = snapshot.runtimeId + ':' + (options.usageSource ?? 'user'); let chain = this.#chains.get(chainId); if (!chain) { chain = new FallbackAgentModel(candidates.map(candidate => ({ ...candidate, model: providerFor(candidate.provider) })), { attributeSources: true }); if (this.#chains.size >= 128) this.#chains.delete(this.#chains.keys().next().value!); this.#chains.set(chainId, chain); } else { this.#chains.delete(chainId); this.#chains.set(chainId, chain); } model = chain; }
    return Object.freeze({ ...snapshot, model });
  }
}
