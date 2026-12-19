import { ConfigLoadError, resolveConfigEnvVars } from '../config/index.ts';
import type { Configuration, ModelPresetConfig } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../agent/skills.ts';
import { resolveSettingsModelRoute } from './settings-models.ts';
import { GatewayReadError } from './reads.ts';
export type DevelopmentModelBinding = Readonly<{ providerBase: string; apiKey: string }>;
export type DevelopmentModelSnapshot = Readonly<{ modelName: string; maxTokens: number; temperature: number; contextWindowTokens: number; reasoningEffort?: string; modelPreset: string | null; runtimeId: string }>;
function selection(metadata: ConfigObject): { name?: string; effort?: string } {
  let name: Json | undefined, overrides: Json | undefined;
  if (Object.hasOwn(metadata, '_nanobot_session_preset')) { const record = metadata._nanobot_session_preset; if (!object(record)) throw new GatewayReadError(400, 'session preset must be an object'); name = record.base_preset; overrides = Object.hasOwn(record, 'overrides') ? record.overrides : {}; }
  else { name = metadata._nanobot_model_preset; if (Object.hasOwn(metadata, '_nanobot_model_preset') && (typeof name !== 'string' || !stripPythonWhitespace(name))) throw new GatewayReadError(400, 'session model preset must be a non-empty string'); overrides = Object.hasOwn(metadata, '_nanobot_model_options') ? metadata._nanobot_model_options : {}; }
  if (name !== undefined && name !== null && (typeof name !== 'string' || !stripPythonWhitespace(name))) throw new GatewayReadError(400, 'session model preset must be a non-empty string');
  if (!object(overrides) || Object.keys(overrides).some(key => !['reasoning_effort', 'codex_fast_mode'].includes(key))) throw new GatewayReadError(400, 'invalid session model options');
  const effort = overrides.reasoning_effort;
  if (effort !== undefined && effort !== null && (typeof effort !== 'string' || !effort || [...effort].length > 256 || stripPythonWhitespace(effort) !== effort || /[\x00-\x1f\x7f]/.test(effort))) throw new GatewayReadError(400, 'reasoning_effort must be a non-empty string or null');
  if (overrides.codex_fast_mode !== undefined && overrides.codex_fast_mode !== null) throw new GatewayReadError(501, 'Codex session options are not implemented by the bound chat fixture');
  return { ...(typeof name === 'string' ? { name: stripPythonWhitespace(name) } : {}), ...(typeof effort === 'string' ? { effort } : {}) };
}
/** Resolve only generation choices; this value cannot grant provider/network/tool authority. */
export function developmentModelSnapshot(input: Configuration, binding: DevelopmentModelBinding, options: { metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): DevelopmentModelSnapshot {
  let config: Configuration; try { config = resolveConfigEnvVars(input, { ...options.environment }); } catch (error) { if (error instanceof ConfigLoadError) throw new GatewayReadError(400, 'configuration environment reference is not set'); throw error; }
  const defaults = config.data.agents.defaults, local = selection(options.metadata ?? {}), name = local.name ?? defaults.modelPreset ?? 'default';
  if (defaults.fallbackModels.length) throw new GatewayReadError(501, 'development model fallback chains are not implemented');
  const preset: ModelPresetConfig = name === 'default' ? { model: defaults.model, provider: defaults.provider, maxTokens: defaults.maxTokens, temperature: defaults.temperature, contextWindowTokens: defaults.contextWindowTokens, supportsImages: defaults.supportsImages, reasoningEffort: defaults.reasoningEffort, api: defaults.api, codexFastMode: null, extraHeaders: null, extraBody: null, extraQuery: null } : Object.hasOwn(config.data.modelPresets, name) ? config.data.modelPresets[name] : (() => { throw new GatewayReadError(400, 'unknown model preset'); })();
  const route = resolveSettingsModelRoute(config, preset), connection = route?.connection;
  if (route?.name !== 'openai' || !connection || connection.apiBase?.replace(/\/+$/, '') !== binding.providerBase.replace(/\/+$/, '') || connection.apiKey !== binding.apiKey) throw new GatewayReadError(501, 'model selection is outside the bound development provider');
  for (const value of [connection.api, preset.api]) if (value && (value.supportedApis.length !== 1 || value.supportedApis[0] !== 'chat_completions' || value.preferredApi !== null && value.preferredApi !== 'chat_completions')) throw new GatewayReadError(501, 'development model API families other than chat completions are not implemented');
  if (connection.useProxy || connection.thinkingStyle || preset.codexFastMode !== null || [connection.extraHeaders, connection.extraBody, connection.extraQuery, preset.extraHeaders, preset.extraBody, preset.extraQuery].some(value => value && Object.keys(value).length)) throw new GatewayReadError(501, 'bound development request overrides are not implemented');
  if (!preset.model || stripPythonWhitespace(preset.model) !== preset.model || [...preset.model].length > 256 || /[\x00-\x1f\x7f]/.test(preset.model)) throw new GatewayReadError(400, 'invalid development model name');
  if (options.hasMedia && !preset.supportsImages) throw new GatewayReadError(501, 'selected development model does not support images and image fallback is not implemented');
  const effort = local.effort ?? preset.reasoningEffort;
  if (effort !== null && (!effort || [...effort].length > 256 || stripPythonWhitespace(effort) !== effort || /[\x00-\x1f\x7f]/.test(effort))) throw new GatewayReadError(400, 'invalid development reasoning effort');
  const result = { modelName: preset.model, maxTokens: preset.maxTokens, temperature: preset.temperature, contextWindowTokens: preset.contextWindowTokens, ...(effort === null ? {} : { reasoningEffort: effort }), modelPreset: name === 'default' ? null : name };
  return Object.freeze({ ...result, runtimeId: 'typescript-development:' + JSON.stringify(result) });
}
