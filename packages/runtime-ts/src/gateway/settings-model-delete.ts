import { Configuration } from '../config/index.ts';
import type { ConfigData } from '../config/index.ts';
import { decode, object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { validateConfig } from '../config/normalize.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { settingsModelScalar } from './settings-model-update.ts';
import { GatewayReadError } from './reads.ts';
/** Python deletes configuration only; durable session/history ownership remains untouched. */
export function deleteSettingsModel(current: Configuration, payload: ConfigObject): Configuration {
  const unknown = Object.keys(payload).filter(key => key !== 'name').sort(); if (unknown.length) throw new GatewayReadError(400, `Unknown model setting: ${unknown[0]}`);
  const name = stripPythonWhitespace(settingsModelScalar(payload.name ?? null, 'name'));
  if (!name || name === 'default') throw new GatewayReadError(400, 'model configuration is required');
  if (!Object.hasOwn(current.data.modelPresets, name)) throw new GatewayReadError(400, 'unknown model configuration');
  if (current.data.agents.defaults.modelPreset === name) throw new GatewayReadError(409, 'the primary model preset cannot be deleted');
  const raw = JSON.parse(JSON.stringify(current.data)) as ConfigData; delete raw.modelPresets[name]; raw.agents.defaults.fallbackModels = raw.agents.defaults.fallbackModels.filter(value => value !== name);
  const decoded = decode(raw); if (!object(decoded)) throw new Error('invalid model deletion snapshot'); validateConfig(decoded);
  return new Configuration(decoded as ConfigData, current.sourcePath, current.userHome, current.oauthSettings);
}
