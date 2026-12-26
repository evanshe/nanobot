import type { SettingsModelMutationOptions } from './settings-model-update.ts';
import { Configuration } from '../config/index.ts';
import type { ConfigData } from '../config/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { appendSettingsModelOrder } from './settings-model-order.ts';
import { settingsModelName, settingsModelNameFold } from './settings-model-names.ts';
import { settingsModelsPayload } from './settings-models.ts';
import { settingsModelScalar, updateSettingsModel } from './settings-model-update.ts';
import { GatewayReadError } from './reads.ts';
/** Create a saved candidate without silently installing an unsupported fallback chain. */
export function createSettingsModel(current: Configuration, payload: ConfigObject, options: SettingsModelMutationOptions = {}): { next: Configuration; name: string } {
  const values = { ...payload };
  for (const field of ['model', 'provider']) if (!stripPythonWhitespace(settingsModelScalar(values[field] ?? null, field))) throw new GatewayReadError(400, `${field} is required`);
  let name: string;
  if (Object.hasOwn(values, 'name')) name = settingsModelName(settingsModelScalar(values.name ?? null, 'name'));
  else { const label = settingsModelScalar(values.label ?? values.displayName ?? null, 'label'); name = stripPythonWhitespace(label).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, ''); if (!name) throw new GatewayReadError(400, 'configuration name is required'); if (name === 'default') throw new GatewayReadError(400, 'configuration name is reserved'); name = name.slice(0, 48).replace(/[-_]+$/, ''); }
  if (Object.keys(current.data.modelPresets).some(key => settingsModelNameFold(key) === settingsModelNameFold(name))) throw new GatewayReadError(409, 'configuration already exists');
  const append = settingsModelScalar(values.append_to_order ?? null, 'append_to_order') === 'true';
  for (const key of ['new_name', 'newName']) if (Object.hasOwn(values, key)) throw new GatewayReadError(400, `Unknown model setting: ${key}`);
  delete values.append_to_order; delete values.label; delete values.displayName; values.name = name;
  if (!stripPythonWhitespace(settingsModelScalar((Object.hasOwn(values, 'supports_images') ? values.supports_images : values.supportsImages) ?? null, 'supports_images'))) { delete values.supportsImages; values.supports_images = true; }
  const raw = JSON.parse(JSON.stringify(current.data)) as ConfigData, defaults = raw.agents.defaults, base = defaults.modelPreset && Object.hasOwn(raw.modelPresets, defaults.modelPreset) ? raw.modelPresets[defaults.modelPreset] : defaults;
  Object.defineProperty(raw.modelPresets, name, { value: { model: '', provider: 'auto', maxTokens: base.maxTokens, contextWindowTokens: base.contextWindowTokens, temperature: base.temperature, reasoningEffort: base.reasoningEffort, supportsImages: true, api: null, codexFastMode: null, extraHeaders: null, extraBody: null, extraQuery: null }, enumerable: true, configurable: true, writable: true });
  if (!Object.keys(current.data.modelPresets).length && settingsModelsPayload(current, options).model_configuration_migratable !== true) { defaults.modelPreset = name; defaults.fallbackModels = []; }
  const seeded = new Configuration(raw, current.sourcePath, current.userHome, current.oauthSettings);
  const next = updateSettingsModel(seeded, values, options).next; return { next: append ? appendSettingsModelOrder(next, name) : next, name };
}
