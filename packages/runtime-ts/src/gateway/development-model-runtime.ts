import { FallbackAgentModel } from '../agent/fallback.ts';
import type { AgentModel } from '../agent/runner.ts';
import type { AgentRuntime } from '../agent/loop.ts';
import type { Configuration } from '../config/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { developmentBoundProviderKeys, developmentModelChainSnapshot } from './development-model.ts';
import type { DevelopmentModelBinding, DevelopmentModelChainSnapshot } from './development-model.ts';
/** One bound transport and a bounded pool of immutable generation chains; no provider discovery or tool authority. */
export class DevelopmentModelRuntime {
  readonly binding: DevelopmentModelBinding; readonly #provider: AgentModel; readonly #chains = new Map<string, FallbackAgentModel>();
  constructor(binding: DevelopmentModelBinding, provider: AgentModel) { this.binding = Object.freeze({ ...binding }); this.#provider = provider; }
  snapshot(config: Configuration, options: { metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): DevelopmentModelChainSnapshot { return developmentModelChainSnapshot(config, this.binding, options); }
  boundProviderKeys(config: Configuration, options: { environment?: Readonly<Record<string, string | undefined>> } = {}): readonly string[] { return developmentBoundProviderKeys(config, this.binding, options); }
  resolve(config: Configuration, options: { metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): AgentRuntime {
    const { candidates, ...snapshot } = this.snapshot(config, options); let model: AgentModel = this.#provider;
    if (candidates.length > 1 || candidates[0].provider !== 'openai') { let chain = this.#chains.get(snapshot.runtimeId); if (!chain) { chain = new FallbackAgentModel(candidates.map(candidate => ({ ...candidate, model: this.#provider })), { attributeSources: true }); if (this.#chains.size >= 128) this.#chains.delete(this.#chains.keys().next().value!); this.#chains.set(snapshot.runtimeId, chain); } else { this.#chains.delete(snapshot.runtimeId); this.#chains.set(snapshot.runtimeId, chain); } model = chain; }
    return Object.freeze({ ...snapshot, model });
  }
}
