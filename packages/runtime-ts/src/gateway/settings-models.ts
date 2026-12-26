import type { Configuration, ModelPresetConfig, ModelAPIConfig, ProviderConfig } from '../config/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { object } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../agent/skills.ts';
import { maskSettingsSecret, redactSettingsRequest, settingsCatalog, settingsProviderConfigured, settingsProviderConnection, settingsProviderName, settingsProviderSpec, unavailableSettingsOAuth } from './settings-provider-metadata.ts';
import type { SettingsOAuthStatus, SettingsProviderSpec } from './settings-provider-metadata.ts';
type Route = { name: string; connection: ProviderConfig };
const apiPayload = (api: ModelAPIConfig | null): ConfigObject | null => api ? { supported_apis: [...api.supportedApis], preferred_api: api.preferredApi } : null;
function title(name: string): string {
  const text = name.replaceAll('-', ' ').replaceAll('_', ' '), lower = [...text.toLowerCase()]; let offset = 0, previous = false;
  return [...text].map(char => { const length = [...char.toLowerCase()].length, lowered = lower.slice(offset, offset + length).join(''); offset += length; const result = previous ? lowered : settingsCatalog.titlecase_overrides[char] ?? char.toUpperCase(); previous = /\p{Cased}/u.test(char); return result; }).join('');
}
function dynamicSpec(name: string, connection: ProviderConfig): SettingsProviderSpec { const spec = structuredClone(settingsCatalog.dynamic); spec.name = settingsProviderName(name); spec.config_key = name; spec.label = connection.displayName || title(name); return spec; }
function legacy(spec: SettingsProviderSpec, connection: ProviderConfig): boolean { return spec.accepts_legacy_custom_config && Boolean(connection.api || connection.displayName || connection.thinkingStyle || connection.apiBase && (!connection.apiKey || connection.apiBase.replace(/\/+$/, '') !== spec.default_api_base.replace(/\/+$/, ''))); }
function connectionSpec(spec: SettingsProviderSpec, connection: ProviderConfig): SettingsProviderSpec { return legacy(spec, connection) ? dynamicSpec(spec.name, connection) : spec; }
function dynamicConnections(config: Configuration): Route[] { const known = new Set(settingsCatalog.providers.map(spec => spec.config_key)); return Object.entries(config.data.providers).filter(([name, value]) => !known.has(name) && object(value)).map(([name, value]) => ({ name, connection: value as ProviderConfig })); }
function dynamicConnection(config: Configuration, name: string, insensitive = true): Route | null { const normalize = (value: string) => insensitive ? value.replaceAll('-', '_').toLowerCase() : value.replaceAll('-', '_'); return dynamicConnections(config).find(item => normalize(item.name) === normalize(name)) ?? null; }
function defaultPreset(config: Configuration): ModelPresetConfig { const d = config.data.agents.defaults; return { model: d.model, provider: d.provider, supportsImages: d.supportsImages, maxTokens: d.maxTokens, contextWindowTokens: d.contextWindowTokens, temperature: d.temperature, reasoningEffort: d.reasoningEffort, api: d.api, codexFastMode: null, extraHeaders: null, extraBody: null, extraQuery: null }; }
/** Metadata routing only: no factory, provider network request or account lookup. */
export function resolveSettingsModelRoute(config: Configuration, preset: ModelPresetConfig): Route | null {
  const forced = preset.provider, all = settingsCatalog.providers;
  const known = (spec: SettingsProviderSpec): Route | null => { const connection = settingsProviderConnection(config, spec.name); return connection ? { name: spec.name, connection } : null; };
  if (forced !== 'auto') { const spec = settingsProviderSpec(forced); return spec ? known(spec) : dynamicConnection(config, forced); }
  const model = preset.model.toLowerCase(), normalized = model.replaceAll('-', '_'), prefix = model.includes('/') ? model.split('/')[0] : '', prefixKey = prefix.replaceAll('-', '_'), prefixed = prefix ? settingsProviderSpec(prefix) : null;
  const legacies = all.map(spec => { const route = known(spec); return route && legacy(spec, route.connection) ? route : null; }).filter((route): route is Route => route !== null), legacyNames = new Set(legacies.map(route => route.name));
  for (const spec of all) { const route = known(spec); if (!spec.is_transcription_only && route && prefix && prefixKey === spec.name && (spec.is_oauth || spec.is_local || spec.is_direct || route.connection.apiKey || legacyNames.has(spec.name))) return route; }
  if (prefix) { const custom = dynamicConnection(config, prefixKey); if (custom) return custom; }
  for (const spec of all) {
    if (spec.is_transcription_only || legacyNames.has(spec.name)) continue; const route = known(spec);
    if (!route || !spec.keywords.some(keyword => model.includes(keyword.toLowerCase()) || normalized.includes(keyword.toLowerCase().replaceAll('-', '_')))) continue;
    if (spec.is_local && (!route.connection.apiBase || prefixed && prefixed.name !== spec.name)) continue;
    if (spec.is_oauth || spec.is_local || spec.is_direct || route.connection.apiKey) return route;
  }
  let local: Route | null = null;
  if (!prefixed) for (const spec of all) { const route = known(spec); if (!spec.is_local || !route?.connection.apiBase) continue; if (spec.detect_by_base_keyword && route.connection.apiBase.includes(spec.detect_by_base_keyword)) return route; local ??= route; }
  if (local) return local;
  for (const spec of all) { const route = known(spec); if (!spec.is_oauth && !spec.is_transcription_only && !legacyNames.has(spec.name) && route?.connection.apiKey) return route; }
  return dynamicConnections(config).find(route => route.connection.apiBase) ?? legacies.find(route => route.connection.apiBase) ?? null;
}
function efforts(provider: string, model: string): string[] {
  const spec = settingsProviderSpec(provider); if (!spec) return ['', 'low', 'medium', 'high']; const lower = model.toLowerCase(), id = lower.split('/').at(-1)!;
  if (settingsCatalog.kimi_k3_models.includes(id)) return ['', 'low', 'high', 'max'];
  if (spec.implicit_reasoning_models.some(pattern => lower.includes(pattern))) return [''];
  const metadata = spec.builtin_models.find(item => item.id === id || Array.isArray(item.aliases) && item.aliases.includes(id)), values = metadata?.reasoning_efforts;
  if (Array.isArray(values) && values.length) return ['', ...values.filter((value): value is string => typeof value === 'string')];
  if (spec.reasoning_effort_remap.length) return ['', ...new Set(spec.reasoning_effort_remap.map(item => item[1]).filter(value => value && value !== 'none'))];
  return ['', 'low', 'medium', 'high'];
}
function modelOptions(config: Configuration, preset: ModelPresetConfig): ConfigObject {
  const route = resolveSettingsModelRoute(config, preset), provider = route?.name || preset.provider, result: ConfigObject = { reasoning_effort: { default: preset.reasoningEffort, values: efforts(provider, preset.model).filter(Boolean) } };
  if (settingsProviderSpec(provider)?.backend === 'openai_codex') {
    const body = { ...route?.connection.extraBody, ...preset.extraBody }, tier = body?.service_tier, inherited = tier === 'ultrafast' ? 'ultrafast' : tier === 'priority', model = stripPythonWhitespace(preset.model).toLowerCase().replace(/^openai-codex\//, '').replace(/^openai_codex\//, '');
    result.codex_fast_mode = { default: preset.codexFastMode ?? inherited, ...(settingsCatalog.codex_ultrafast_models.includes(model) ? { ultrafast_supported: true } : {}) };
  }
  return result;
}
function providerRow(name: string, spec: SettingsProviderSpec, connection: ProviderConfig, oauth: (spec: SettingsProviderSpec) => SettingsOAuthStatus): ConfigObject {
  const row = structuredClone(spec.row_template), status = spec.is_oauth ? oauth(spec) : null, apis = spec.is_direct && connection.api ? connection.api.supportedApis : spec.request_apis, extended = connection as ProviderConfig & { region?: string | null; profile?: string | null };
  return { ...row, name, label: spec.label, is_custom: spec.is_named_custom, configured: settingsProviderConfigured(spec, connection, status ?? unavailableSettingsOAuth()), api_key_hint: maskSettingsSecret(connection.apiKey), api_base: connection.apiBase, request_apis: [...apis], adapter_request_apis: [...spec.request_apis], api: apiPayload(connection.api), model_api_configurable: apis.length > 1, extra_headers: redactSettingsRequest(connection.extraHeaders), extra_query: redactSettingsRequest(connection.extraQuery), extra_body: redactSettingsRequest(connection.extraBody), thinking_style: connection.thinkingStyle, region: extended.region ?? null, profile: extended.profile ?? null, use_proxy: connection.useProxy, ...(status ? { oauth_account: status.account, oauth_expires_at: status.expires_at, oauth_login_supported: status.login_supported } : {}) };
}
function migrationPresent(config: Configuration, editable: boolean, oauth: (spec: SettingsProviderSpec) => SettingsOAuthStatus): boolean {
  if (editable) return false; const d = config.data.agents.defaults; if (d.fallbackModels.length) return true;
  let provider = d.provider;
  const resolve = (name: string) => { const spec = settingsProviderSpec(name); if (spec) { const connection = settingsProviderConnection(config, spec.name); return connection ? { spec: connectionSpec(spec, connection), connection } : null; } const custom = dynamicConnection(config, name, false); return custom ? { spec: dynamicSpec(custom.name, custom.connection), connection: custom.connection } : null; };
  if (provider === 'auto') { const prefix = d.model.includes('/') ? d.model.split('/')[0] : ''; provider = prefix && resolve(prefix) ? prefix : resolveSettingsModelRoute(config, defaultPreset(config))?.name || ''; }
  if (!provider || provider === 'auto') return false; const resolved = resolve(provider); return resolved ? settingsProviderConfigured(resolved.spec, resolved.connection, oauth(resolved.spec)) : false;
}
/** Read-only model/provider metadata; saved preferences do not activate an execution adapter. */
export function settingsModelsPayload(config: Configuration, options: { oauthStatus?: (provider: SettingsProviderSpec) => SettingsOAuthStatus } = {}): ConfigObject {
  const d = config.data.agents.defaults, presets = config.data.modelPresets, active = d.modelPreset || 'default', baseline = defaultPreset(config), effective = active === 'default' ? baseline : presets[active], oauth = options.oauthStatus ?? unavailableSettingsOAuth, route = resolveSettingsModelRoute(config, effective), resolved = route?.name || effective.provider, selected = effective.provider !== 'auto' ? settingsProviderSpec(effective.provider)?.name ?? resolved : resolved;
  const providers: ConfigObject[] = [];
  for (const canonical of settingsCatalog.providers) {
    if (canonical.settings_alias_for) continue; const candidates = [canonical, ...settingsCatalog.providers.filter(spec => spec.settings_alias_for === canonical.name)], chosen = candidates.find(spec => spec.name === selected) ?? candidates.find(spec => { const connection = settingsProviderConnection(config, spec.name); return connection && settingsProviderConfigured(spec, connection, oauth(spec)); }) ?? canonical, connection = settingsProviderConnection(config, chosen.name); if (!connection) continue;
    const spec = connectionSpec(chosen, connection), row = providerRow(chosen.name, spec, connection, oauth); if (!spec.is_named_custom) row.label = canonical.label; providers.push(row);
  }
  for (const custom of dynamicConnections(config)) providers.push(providerRow(custom.name, dynamicSpec(custom.name, custom.connection), custom.connection, oauth));
  const model_presets: ConfigObject[] = [{ name: 'default', label: 'Default', active: active === 'default', is_default: true, model: d.model, provider: d.provider, resolved_provider: resolveSettingsModelRoute(config, baseline)?.name ?? null, max_tokens: d.maxTokens, context_window_tokens: d.contextWindowTokens, temperature: d.temperature, supports_images: d.supportsImages, reasoning_effort: d.reasoningEffort, model_options: modelOptions(config, baseline), api: apiPayload(d.api), reasoning_effort_values: efforts(resolveSettingsModelRoute(config, baseline)?.name || d.provider, d.model) }];
  for (const [name, preset] of Object.entries(presets)) { const provider = resolveSettingsModelRoute(config, preset)?.name || preset.provider; model_presets.push({ name, label: name, active: active === name, is_default: false, model: preset.model, provider: preset.provider, resolved_provider: provider, max_tokens: preset.maxTokens, context_window_tokens: preset.contextWindowTokens, temperature: preset.temperature, supports_images: preset.supportsImages, reasoning_effort: preset.reasoningEffort, codex_fast_mode: preset.codexFastMode, model_options: modelOptions(config, preset), api: apiPayload(preset.api), extra_headers: redactSettingsRequest(preset.extraHeaders), extra_query: redactSettingsRequest(preset.extraQuery), extra_body: redactSettingsRequest(preset.extraBody), reasoning_effort_values: efforts(provider, preset.model) }); }
  const editable = Boolean(d.modelPreset && d.modelPreset !== 'default' && presets[d.modelPreset] && d.fallbackModels.every(item => typeof item === 'string'));
  return { model_api_resolution_supported: true, provider_api_configuration_supported: true, agent: { model: effective.model, provider: selected, resolved_provider: resolved, has_api_key: Boolean(route?.connection.apiKey), model_preset: active, max_tokens: effective.maxTokens, context_window_tokens: effective.contextWindowTokens, temperature: effective.temperature, supports_images: effective.supportsImages, reasoning_effort: effective.reasoningEffort, api: apiPayload(effective.api), timezone: d.timezone, tool_hint_max_length: d.toolHintMaxLength }, model_presets, model_request_overrides_supported: true, model_call_order: editable ? [d.modelPreset!, ...d.fallbackModels.filter((item): item is string => typeof item === 'string')] : [], model_call_order_editable: editable, image_fallback_configured: d.fallbackModels.some(item => typeof item === 'string' ? presets[item].supportsImages : item.supportsImages), model_configuration_migratable: migrationPresent(config, editable, oauth), providers };
}

// Shared metadata-only resolution for settings writes; no provider construction.
export const settingsConnectionSpec = connectionSpec;
export const settingsDynamicSpec = dynamicSpec;
export const settingsDynamicConnections = dynamicConnections;
