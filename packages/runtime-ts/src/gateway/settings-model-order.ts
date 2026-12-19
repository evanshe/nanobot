import { isDeepStrictEqual } from 'node:util';
import { Configuration } from '../config/index.ts';
import type { ConfigData } from '../config/index.ts';
import { decode, object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { validateConfig } from '../config/normalize.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { settingsModelsPayload } from './settings-models.ts';
import { GatewayReadError } from './reads.ts';
export function setSettingsModelOrder(current: Configuration, names: readonly string[]): { next: Configuration; changed: boolean } {
  const unknown = names.find(name => !Object.hasOwn(current.data.modelPresets, name)); if (unknown !== undefined) throw new GatewayReadError(400, `unknown model preset: ${unknown}`);
  const state = settingsModelsPayload(current); if (state.model_call_order_editable !== true && state.model_configuration_migratable === true) throw new GatewayReadError(409, 'convert the existing model configuration to presets first');
  const defaults = current.data.agents.defaults, changed = defaults.modelPreset !== names[0] || !isDeepStrictEqual(defaults.fallbackModels, names.slice(1)); if (!changed) return { next: current, changed: false };
  const raw = JSON.parse(JSON.stringify(current.data)) as ConfigData; raw.agents.defaults.modelPreset = names[0]; raw.agents.defaults.fallbackModels = names.slice(1); const decoded = decode(raw); if (!object(decoded)) throw new Error('invalid model order snapshot'); validateConfig(decoded);
  return { next: new Configuration(decoded as ConfigData, current.sourcePath, current.userHome, current.oauthSettings), changed: true };
}
export function updateSettingsModelOrder(current: Configuration, payload: ConfigObject): { next: Configuration; changed: boolean } {
  const unknown = Object.keys(payload).filter(key => !['order', 'presetNames'].includes(key)).sort(); if (unknown.length) throw new GatewayReadError(400, `Unknown model call order setting: ${unknown[0]}`);
  const field = Object.hasOwn(payload, 'order') ? 'order' : Object.hasOwn(payload, 'presetNames') ? 'presetNames' : null; if (field === null) throw new GatewayReadError(400, 'model call order is required'); let value: unknown = payload[field];
  if (value === null || value === '') throw new GatewayReadError(400, 'model call order must be a JSON array');
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { throw new GatewayReadError(400, 'model call order must be a JSON array'); } }
  const error = 'model call order must contain at least one preset'; if (!Array.isArray(value) || !value.length) throw new GatewayReadError(400, error);
  const names: string[] = []; for (const name of value) { if (typeof name !== 'string' || !stripPythonWhitespace(name)) throw new GatewayReadError(400, error); names.push(stripPythonWhitespace(name)); }
  return setSettingsModelOrder(current, names);
}
export function appendSettingsModelOrder(current: Configuration, name: string): Configuration { const payload = settingsModelsPayload(current), order = Array.isArray(payload.model_call_order) ? payload.model_call_order.filter((value): value is string => typeof value === 'string') : []; if (!order.includes(name)) order.push(name); return setSettingsModelOrder(current, order).next; }
