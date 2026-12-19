import { Configuration } from '../config/index.ts';
import type { ConfigData, ModelPresetConfig } from '../config/index.ts';
import { decode, object } from '../config/decoder.ts';
import { validateConfig } from '../config/normalize.ts';
import { settingsModelsPayload } from './settings-models.ts';
import { GatewayReadError } from './reads.ts';
import folding from './casefold.json' with { type: 'json' };
const table: Readonly<Record<string, string>> = folding;
const fold = (value: string): string => [...value].map(char => table[char] ?? char).join('');
/** Materialize legacy primary/inline candidates; runtime-bound validation precedes persistence. */
export function migrateSettingsModels(current: Configuration): { next: Configuration; changed: boolean } {
  const payload = settingsModelsPayload(current);
  if (payload.model_call_order_editable === true) return { next: current, changed: false };
  if (payload.model_configuration_migratable !== true) throw new GatewayReadError(409, 'there is no legacy model configuration to convert');
  const raw = JSON.parse(JSON.stringify(current.data)) as ConfigData, defaults = raw.agents.defaults;
  const primary: ModelPresetConfig = defaults.modelPreset && defaults.modelPreset !== 'default' ? raw.modelPresets[defaults.modelPreset] : { model: defaults.model, provider: defaults.provider, maxTokens: defaults.maxTokens, temperature: defaults.temperature, contextWindowTokens: defaults.contextWindowTokens, supportsImages: defaults.supportsImages, reasoningEffort: defaults.reasoningEffort, api: defaults.api, codexFastMode: null, extraHeaders: null, extraBody: null, extraQuery: null };
  const names = new Set(Object.keys(raw.modelPresets).map(fold));
  function add(preset: ModelPresetConfig): string {
    const label = preset.model.split('/').at(-1) || preset.model;
    let base = label.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, ''); if (!base || base === 'default') base = 'model'; if (base.length > 48) base = base.slice(0, 48).replace(/[-_]+$/, '');
    let name = base, suffix = 2; while (names.has(fold(name))) name = `${base}-${suffix++}`;
    names.add(fold(name)); Object.defineProperty(raw.modelPresets, name, { value: preset, enumerable: true, configurable: true, writable: true }); return name;
  }
  if (!defaults.modelPreset || defaults.modelPreset === 'default') defaults.modelPreset = add({ ...primary, codexFastMode: null, extraHeaders: null, extraBody: null, extraQuery: null });
  defaults.fallbackModels = defaults.fallbackModels.map(fallback => typeof fallback === 'string' ? fallback : add({ ...fallback, maxTokens: fallback.maxTokens ?? primary.maxTokens, temperature: fallback.temperature ?? primary.temperature, contextWindowTokens: fallback.contextWindowTokens ?? primary.contextWindowTokens, codexFastMode: null }));
  const decoded = decode(raw); if (!object(decoded)) throw new Error('invalid model migration snapshot'); validateConfig(decoded);
  return { next: new Configuration(decoded as ConfigData, current.sourcePath, current.userHome, current.oauthSettings), changed: true };
}
