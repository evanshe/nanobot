import { ConfigLoadError, resolveConfigEnvVars, Configuration } from '../config/index.ts';
import type { ModelPresetConfig, ProviderConfig } from '../config/index.ts';
import { readSessionModelSelection, SessionModelSelectionError } from '../session/model-selection.ts';
import type { ConfigObject } from '../config/decoder.ts';
import folding from './casefold.json' with { type: 'json' };
import { stripPythonWhitespace } from '../agent/skills.ts';
import { automaticResponsesApi } from './settings-model-api.ts';
import { resolveSettingsModelRoute, settingsConnectionSpec, settingsDynamicSpec } from './settings-models.ts';
import { settingsProviderConnection, settingsProviderSpec } from './settings-provider-metadata.ts';
import { GatewayReadError } from './reads.ts';
export type DevelopmentTransportBinding = Readonly<{ providerBase: string; apiKey: string }>;
export type DevelopmentModelBinding = DevelopmentTransportBinding & Readonly<{ additionalBindings?: readonly DevelopmentTransportBinding[]; responses?: boolean }>;
export const developmentTransportBindings = (binding: DevelopmentModelBinding): readonly DevelopmentTransportBinding[] => [binding, ...binding.additionalBindings ?? []];
type ModelOptions = { metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> };
export type DevelopmentModelSnapshot = Readonly<{ modelName: string; maxTokens: number; temperature: number; contextWindowTokens: number; reasoningEffort?: string; modelPreset: string | null; runtimeId: string; requestApi?: 'responses' | 'chat_completions'; responsesFallback?: boolean; responsesReplay?: 'plaintext' | 'encrypted' }>;
function resolvedEnvironment(input: Configuration, options: ModelOptions): Configuration {
  try { return resolveConfigEnvVars(input, { ...options.environment }); } catch (error) { if (error instanceof ConfigLoadError) throw new GatewayReadError(400, 'configuration environment reference is not set'); throw error; }
}
function boundConnection(name: string | undefined, connection: ProviderConfig | null | undefined, binding: DevelopmentModelBinding): ProviderConfig {
  if (name && name !== 'openai' && name !== 'custom' && settingsProviderSpec(name)) throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
  if (!name || !connection || !developmentTransportBindings(binding).some(transport => connection.apiBase?.replace(/\/+$/, '') === transport.providerBase.replace(/\/+$/, '') && connection.apiKey === transport.apiKey)) throw new GatewayReadError(501, 'model selection is outside the bound development provider');
  const api = connection.api; if (!binding.responses && api && (!api.supportedApis.includes('chat_completions') || api.preferredApi !== null && api.preferredApi !== 'chat_completions')) throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
  if (connection.useProxy || connection.thinkingStyle || [connection.extraHeaders, connection.extraBody, connection.extraQuery].some(value => value && Object.keys(value).length)) throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1'); return connection;
}
/** Only logical names may vary; these connections share the operator's exact bound transport. */
export function developmentBoundProviderKeys(input: Configuration, binding: DevelopmentModelBinding, options: ModelOptions = {}): readonly string[] {
  const config = resolvedEnvironment(input, options), result: string[] = []; for (const name of Object.keys(config.data.providers)) { try { boundConnection(name, settingsProviderConnection(config, name), binding); result.push(name); } catch (error) { if (!(error instanceof GatewayReadError)) throw error; } } return result;
}
function legacyPreset(config: Configuration): ModelPresetConfig { const defaults = config.data.agents.defaults; return { model: defaults.model, provider: defaults.provider, maxTokens: defaults.maxTokens, temperature: defaults.temperature, contextWindowTokens: defaults.contextWindowTokens, supportsImages: defaults.supportsImages, reasoningEffort: defaults.reasoningEffort, api: defaults.api, codexFastMode: null, extraHeaders: null, extraBody: null, extraQuery: null }; }
export function resolveSessionPresetName(config: Configuration, name: string): string {
  if (name === 'default' || Object.hasOwn(config.data.modelPresets, name)) return name;
  const table: Readonly<Record<string, string>> = folding, fold = (value: string) => [...value].map(char => table[char] ?? char).join('');
  const folded = fold(name), matches = [...new Set(['default', ...Object.keys(config.data.modelPresets)])].filter(candidate => fold(candidate) === folded);
  if (matches.length === 1) return matches[0]; throw new GatewayReadError(400, 'unknown model preset');
}
function selectedPreset(config: Configuration, name: string): ModelPresetConfig { if (name === 'default') return legacyPreset(config); if (Object.hasOwn(config.data.modelPresets, name)) return config.data.modelPresets[name]; throw new GatewayReadError(400, 'unknown model preset'); }
/** Resolve only generation choices; this value cannot grant provider/network/tool authority. */
export function developmentModelSnapshot(input: Configuration, binding: DevelopmentModelBinding, options: ModelOptions = {}): DevelopmentModelSnapshot {
  const config = resolvedEnvironment(input, options); if (config.data.agents.defaults.fallbackModels.length) throw new GatewayReadError(501, 'development model fallback chains are not implemented'); return snapshotResolved(config, binding, options);
}
function snapshotResolved(config: Configuration, binding: DevelopmentModelBinding, options: ModelOptions, selected?: { name: string; preset: ModelPresetConfig }): DevelopmentModelSnapshot {
  let local; try { local = readSessionModelSelection(options.metadata ?? {}); } catch (error) { if (error instanceof SessionModelSelectionError) throw new GatewayReadError(400, error.message); throw error; }
  if (local.codexFastMode !== null) throw new GatewayReadError(501, 'Codex session options are not implemented by the bound chat fixture');
  const defaults = config.data.agents.defaults, name = selected?.name ?? (local.basePreset === null ? defaults.modelPreset ?? 'default' : resolveSessionPresetName(config, local.basePreset));
  const preset = selected?.preset ?? selectedPreset(config, name);
  const route = resolveSettingsModelRoute(config, preset); boundConnection(route?.name, route?.connection, binding);
  if (route!.name !== 'openai' && preset.model.includes('/') && preset.model.split('/')[0].replaceAll('-', '_').toLowerCase() === route!.name.replaceAll('-', '_').toLowerCase()) throw new GatewayReadError(501, 'custom provider model prefixes are not implemented');
  for (const value of [preset.api]) if (!binding.responses && value && (!value.supportedApis.includes('chat_completions') || value.preferredApi !== null && value.preferredApi !== 'chat_completions')) throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
  if (preset.codexFastMode !== null || [preset.extraHeaders, preset.extraBody, preset.extraQuery].some(value => value && Object.keys(value).length)) throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
  if (!preset.model || stripPythonWhitespace(preset.model) !== preset.model || [...preset.model].length > 256 || /[\x00-\x1f\x7f]/.test(preset.model)) throw new GatewayReadError(400, 'invalid development model name');
  if (options.hasMedia && !preset.supportsImages) throw new GatewayReadError(501, 'selected development model does not support images and image fallback is not implemented');
  const effort = local.reasoningEffort ?? preset.reasoningEffort;
  if (effort !== null && (!effort || [...effort].length > 256 || stripPythonWhitespace(effort) !== effort || /[\x00-\x1f\x7f]/.test(effort))) throw new GatewayReadError(400, 'invalid development reasoning effort');
  const protocol = binding.responses ? requestProtocol(route!, preset, effort) : {};
  const result = { ...protocol, modelName: preset.model, maxTokens: preset.maxTokens, temperature: preset.temperature, contextWindowTokens: preset.contextWindowTokens, ...(effort === null ? {} : { reasoningEffort: effort }), modelPreset: selected ? selected.name || null : local.basePreset === null ? defaults.modelPreset : name };
  return Object.freeze({ ...result, runtimeId: 'typescript-development:' + JSON.stringify({ ...result, provider: route!.name, transport: developmentTransportBindings(binding).findIndex(transport => route!.connection.apiBase?.replace(/\/+$/, '') === transport.providerBase.replace(/\/+$/, '') && route!.connection.apiKey === transport.apiKey) }) });
}

function requestProtocol(route: NonNullable<ReturnType<typeof resolveSettingsModelRoute>>, preset: ModelPresetConfig, effort: string | null): Pick<DevelopmentModelSnapshot, 'requestApi' | 'responsesFallback' | 'responsesReplay'> {
  const { name, connection } = route, canonical = settingsProviderSpec(name);
  const spec = canonical ? settingsConnectionSpec(canonical, connection) : settingsDynamicSpec(name, connection);
  for (const api of [connection.api, preset.api]) {
    if (api?.supportedApis.some(value => !spec.request_apis.includes(value))) throw new GatewayReadError(400, 'unsupported model API for the bound provider');
  }
  if (connection.api && !spec.row_template.provider_api_configurable) throw new GatewayReadError(400, 'provider does not support connection API declarations');
  if (spec.is_direct && connection.api && preset.api?.supportedApis.some(api => !connection.api!.supportedApis.includes(api))) throw new GatewayReadError(400, 'model API exceeds the bound connection declaration');
  const declared = preset.api ?? connection.api;
  const supported = declared?.supportedApis ?? spec.request_apis;
  const automatic = automaticResponsesApi(spec, connection, preset.model, effort);
  const api = declared?.preferredApi ?? (supported.includes(automatic) ? automatic : supported[0]);
  if (api !== 'responses' && api !== 'chat_completions') throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
  return { requestApi: api, ...(api === 'responses' ? { responsesFallback: supported.includes('chat_completions'), responsesReplay: spec.responses?.reasoning_replay === 'none' ? undefined : spec.responses?.reasoning_replay } : {}) };
}

export type DevelopmentChainCandidate = DevelopmentModelSnapshot & Readonly<{ provider: string; preset: string; supportsImages: boolean }>;
export type DevelopmentModelChainSnapshot = DevelopmentModelSnapshot & Readonly<{ candidates: readonly DevelopmentChainCandidate[] }>;
/** Validate every named/inline candidate against the same already bound provider before persistence or execution. */
export function developmentModelChainSnapshot(input: Configuration, binding: DevelopmentModelBinding, options: ModelOptions = {}): DevelopmentModelChainSnapshot {
  const config = resolvedEnvironment(input, options), defaults = config.data.agents.defaults;
  if (defaults.fallbackModels.length > 31) throw new GatewayReadError(413, 'development fallback chain exceeds thirty-two models');
  const primary = snapshotResolved(config, binding, { ...options, hasMedia: defaults.fallbackModels.length ? false : options.hasMedia }), primaryPreset = selectedPreset(config, primary.modelPreset ?? 'default');
  const candidates: DevelopmentChainCandidate[] = [{ ...primary, provider: resolveSettingsModelRoute(config, primaryPreset)!.name, preset: primary.modelPreset ?? '', supportsImages: primaryPreset.supportsImages }];
  for (const fallback of defaults.fallbackModels) {
    let name: string, preset: ModelPresetConfig;
    if (typeof fallback === 'string') { if (!Object.hasOwn(config.data.modelPresets, fallback)) throw new GatewayReadError(400, 'unknown model preset'); name = fallback; preset = config.data.modelPresets[fallback]; }
    else { name = ''; preset = { model: fallback.model, provider: fallback.provider, supportsImages: fallback.supportsImages, maxTokens: fallback.maxTokens ?? primaryPreset.maxTokens, contextWindowTokens: fallback.contextWindowTokens ?? primaryPreset.contextWindowTokens, temperature: fallback.temperature ?? primaryPreset.temperature, reasoningEffort: fallback.reasoningEffort, api: fallback.api, extraHeaders: fallback.extraHeaders, extraBody: fallback.extraBody, extraQuery: fallback.extraQuery, codexFastMode: null }; }
    const snapshot = snapshotResolved(config, binding, {}, { name, preset }); candidates.push({ ...snapshot, provider: resolveSettingsModelRoute(config, preset)!.name, preset: name, supportsImages: preset.supportsImages });
  }
  if (candidates.some(candidate => !Number.isSafeInteger(candidate.maxTokens) || candidate.maxTokens <= 0 || !Number.isSafeInteger(candidate.contextWindowTokens) || candidate.contextWindowTokens <= 0)) throw new GatewayReadError(400, 'invalid development generation budget');
  if (options.hasMedia && !candidates.some(candidate => candidate.supportsImages)) throw new GatewayReadError(501, 'selected development models do not support images');
  const frozen = Object.freeze(candidates.map(candidate => Object.freeze(candidate))), contextWindowTokens = Math.min(...candidates.map(candidate => candidate.contextWindowTokens));
  return Object.freeze({ ...primary, contextWindowTokens, runtimeId: candidates.length === 1 ? primary.runtimeId : 'typescript-development-chain:' + JSON.stringify(frozen), candidates: frozen });
}
