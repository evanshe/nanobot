import { Configuration } from '../config/index.ts';
import type { ConfigData } from '../config/index.ts';
import { decode, object } from '../config/decoder.ts';
import { validateConfig } from '../config/normalize.ts';
import { settingsModelsPayload } from './settings-models.ts';
import { GatewayReadError } from './reads.ts';
import folding from './casefold.json' with { type: 'json' };
const table: Readonly<Record<string, string>> = folding;
const fold = (value: string): string => [...value].map(char => table[char] ?? char).join('');
/** Materialize the supported legacy primary; runtime-bound validation precedes persistence. */
export function migrateSettingsModels(current: Configuration): { next: Configuration; changed: boolean } {
  const payload = settingsModelsPayload(current);
  if (payload.model_call_order_editable === true) return { next: current, changed: false };
  if (payload.model_configuration_migratable !== true) throw new GatewayReadError(409, 'there is no legacy model configuration to convert');
  if (current.data.agents.defaults.fallbackModels.length) throw new GatewayReadError(501, 'development model fallback migration is not implemented');
  const raw = JSON.parse(JSON.stringify(current.data)) as ConfigData, defaults = raw.agents.defaults, model = defaults.model, label = model.split('/').at(-1) || model;
  let base = label.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, ''); if (!base || base === 'default') base = 'model'; if (base.length > 48) base = base.slice(0, 48).replace(/[-_]+$/, '');
  const names = new Set(Object.keys(raw.modelPresets).map(fold)); let name = base, suffix = 2; while (names.has(fold(name))) name = `${base}-${suffix++}`;
  Object.defineProperty(raw.modelPresets, name, { value: { model, provider: defaults.provider, maxTokens: defaults.maxTokens, temperature: defaults.temperature, contextWindowTokens: defaults.contextWindowTokens, supportsImages: defaults.supportsImages, reasoningEffort: defaults.reasoningEffort, api: defaults.api, codexFastMode: null, extraHeaders: null, extraBody: null, extraQuery: null }, enumerable: true, configurable: true, writable: true }); defaults.modelPreset = name;
  const decoded = decode(raw); if (!object(decoded)) throw new Error('invalid model migration snapshot'); validateConfig(decoded);
  return { next: new Configuration(decoded as ConfigData, current.sourcePath, current.userHome, current.oauthSettings), changed: true };
}
