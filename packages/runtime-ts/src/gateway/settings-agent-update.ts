import type { SettingsModelMutationOptions } from './settings-model-update.ts';
import { isDeepStrictEqual } from 'node:util';
import { Configuration } from '../config/index.ts';
import type { ConfigData, ModelPresetConfig } from '../config/index.ts';
import { decode, object, DecodeError } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { validateConfig } from '../config/normalize.ts';
import { stripPythonWhitespace } from '../agent/skills.ts';
import { parseSettingsModelApi, settingsModelScalar, settingsModelPositive } from './settings-model-update.ts';
import { settingsProviderConfigured } from './settings-provider-metadata.ts';
import { resolveSettingsModelRoute } from './settings-models.ts';
import { resolveSettingsProvider } from './settings-providers.ts';
import { GatewayReadError } from './reads.ts';
/** Legacy agent DTO; generation choices apply live and static system settings retain restart state. */
export function updateSettingsAgent(current: Configuration, payload: ConfigObject, options: SettingsModelMutationOptions = {}): { next: Configuration; changed: boolean } {
  const aliases = { model_preset: 'modelPreset', context_window_tokens: 'contextWindowTokens', tool_hint_max_length: 'toolHintMaxLength' }, allowed = new Set(['model', 'provider', 'api', 'timezone', ...Object.keys(aliases), ...Object.values(aliases)]), unknown = Object.keys(payload).filter(key => !allowed.has(key)).sort(); if (unknown.length) throw new GatewayReadError(400, `Unknown agent setting: ${unknown[0]}`);
  const values = { ...payload }; for (const [snake, camel] of Object.entries(aliases)) if (!Object.hasOwn(values, snake) && Object.hasOwn(values, camel)) values[snake] = values[camel];
  const raw = JSON.parse(JSON.stringify(current.data)) as ConfigData, defaults = raw.agents.defaults; let identity = false;
  if (Object.hasOwn(values, 'model_preset')) { const name = stripPythonWhitespace(settingsModelScalar(values.model_preset, 'model_preset')), selected = !name || name === 'default' ? null : name; if (selected !== null && !Object.hasOwn(raw.modelPresets, selected)) throw new GatewayReadError(400, 'unknown model preset'); defaults.modelPreset = selected; }
  for (const field of ['model', 'provider'] as const) if (Object.hasOwn(values, field)) { const value = stripPythonWhitespace(settingsModelScalar(values[field], field)); if (!value) throw new GatewayReadError(400, `${field} is required`); if (field === 'provider' && value !== 'auto') { const resolved = resolveSettingsProvider(current, value); if (!resolved) throw new GatewayReadError(400, 'unknown provider'); if (resolved.spec.is_transcription_only) throw new GatewayReadError(400, 'provider does not support chat models'); if (!settingsProviderConfigured(resolved.spec, resolved.connection, options.oauthStatus?.(resolved.spec))) throw new GatewayReadError(400, 'provider is not configured'); } identity ||= defaults[field] !== value; defaults[field] = value; }
  if (Object.hasOwn(values, 'context_window_tokens')) defaults.contextWindowTokens = settingsModelPositive(values.context_window_tokens, 'context_window_tokens');
  if (Object.hasOwn(values, 'api')) defaults.api = parseSettingsModelApi(values.api); else if (identity) defaults.api = null;
  if (Object.hasOwn(values, 'timezone')) { const zone = stripPythonWhitespace(settingsModelScalar(values.timezone, 'timezone')); if (!zone) throw new GatewayReadError(400, 'timezone is required'); try { new Intl.DateTimeFormat('en', { timeZone: zone }).format(); } catch { throw new GatewayReadError(400, 'invalid timezone'); } defaults.timezone = zone; defaults.timezoneMode = 'manual'; }
  if (Object.hasOwn(values, 'tool_hint_max_length')) { const length = settingsModelPositive(values.tool_hint_max_length, 'tool_hint_max_length'); if (length < 20 || length > 500) throw new GatewayReadError(400, 'tool_hint_max_length must be between 20 and 500'); defaults.toolHintMaxLength = length; }
  try {
    const decoded = decode(raw); if (!object(decoded)) throw new Error('invalid agent update snapshot'); validateConfig(decoded); const next = new Configuration(decoded as ConfigData, current.sourcePath, current.userHome, current.oauthSettings);
    if (Object.hasOwn(values, 'api') && defaults.api) { const preset: ModelPresetConfig = { model: defaults.model, provider: defaults.provider, maxTokens: defaults.maxTokens, temperature: defaults.temperature, contextWindowTokens: defaults.contextWindowTokens, supportsImages: defaults.supportsImages, reasoningEffort: defaults.reasoningEffort, api: defaults.api, codexFastMode: null, extraHeaders: null, extraBody: null, extraQuery: null }, route = resolveSettingsModelRoute(next, preset), resolved = resolveSettingsProvider(next, route?.name || preset.provider); if (!resolved) throw new GatewayReadError(400, 'unknown provider'); const unsupported = defaults.api.supportedApis.filter(api => !resolved.spec.request_apis.includes(api)).sort(); if (unsupported.length) throw new GatewayReadError(400, `Provider '${resolved.spec.label}' does not support ${unsupported.join(', ')}. Available request APIs: ${resolved.spec.request_apis.join(', ')}.`); }
    return { next, changed: !isDeepStrictEqual(current.data.agents.defaults, next.data.agents.defaults) };
  } catch (error) { if (error instanceof DecodeError) throw new GatewayReadError(400, error.message); throw error; }
}
