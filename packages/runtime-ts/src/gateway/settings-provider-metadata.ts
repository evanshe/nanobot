import type { Configuration, ProviderConfig } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import rawCatalog from './settings-catalog.json' with { type: 'json' };
import { GatewayReadError } from './reads.ts';
export type SettingsResponses = { models: string[]; model_prefixes: string[]; route_reasoning: boolean; requires_direct_openai_base: boolean; supports_hosted_web_search: boolean; reasoning_replay: 'plaintext' | 'encrypted' | 'none'; endpoint_models: [string, string[]][] };
export type SettingsProviderSpec = { name: string; config_key: string; label: string; backend: string; model_catalog: string; responses: SettingsResponses | null; strip_model_prefix: boolean; strip_model_prefixes: string[]; default_api_base: string; env_key: string; is_oauth: boolean; is_local: boolean; is_direct: boolean; is_gateway: boolean; is_transcription_only: boolean; accepts_legacy_custom_config: boolean; is_named_custom: boolean; settings_alias_for: string; keywords: string[]; detect_by_base_keyword: string; request_apis: string[]; row_template: ConfigObject; builtin_models: ConfigObject[]; implicit_reasoning_models: string[]; reasoning_effort_remap: string[][] };
type SettingsCatalog = { providers: SettingsProviderSpec[]; dynamic: SettingsProviderSpec; search_providers: ConfigObject[]; image_providers: { name: string; models: string[] }[]; transcription_providers: { name: string; default_model: string; aliases: string[] }[]; kimi_k3_models: string[]; codex_ultrafast_models: string[]; secret_keys: string[]; secret_suffixes: string[]; redacted_secret: string; decimal_zeroes: number[]; model_name_nonprintable: string; titlecase_overrides: Record<string, string> };
// Immutable build-time metadata is generated/checked against Python, never a user file.
export const settingsCatalog = rawCatalog as unknown as SettingsCatalog;
export const settingsProviderName = (name: string): string => name.replaceAll('-', '_').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z])([A-Z])/g, '$1_$2').replace(/([0-9])([A-Z])/g, '$1_$2').replace(/([a-z])([0-9])/g, '$1_$2').toLowerCase();
export const settingsProviderSpec = (name: string): SettingsProviderSpec | null => settingsCatalog.providers.find(spec => spec.name === settingsProviderName(name)) ?? null;
export function settingsProviderConnection(config: Configuration, name: string): ProviderConfig | null {
  const spec = settingsProviderSpec(name), candidate = config.data.providers[spec?.config_key ?? name]; return object(candidate) ? candidate as ProviderConfig : null;
}
export type SettingsOAuthStatus = { configured: boolean; account: string | null; expires_at: number | null; login_supported: boolean };
export const unavailableSettingsOAuth = (): SettingsOAuthStatus => ({ configured: false, account: null, expires_at: null, login_supported: false });
export function settingsProviderConfigured(spec: SettingsProviderSpec, connection: ProviderConfig, oauth: SettingsOAuthStatus = unavailableSettingsOAuth()): boolean {
  if (spec.is_oauth) return oauth.configured;
  const extended = connection as ProviderConfig & { region?: string | null; profile?: string | null };
  if (spec.name === 'azure_openai' || spec.backend === 'openai_compat' && spec.is_direct && !spec.default_api_base) return Boolean(connection.apiBase);
  if (!(spec.name === 'azure_openai' || spec.is_local || spec.is_direct)) return Boolean(connection.apiKey);
  return Boolean(connection.apiKey || connection.apiBase || extended.region || extended.profile);
}
export function maskSettingsSecret(secret: string | null | undefined): string | null { if (!secret) return null; const chars = [...secret]; return chars.length <= 8 ? '••••' : chars.slice(0, 4).join('') + '••••' + chars.slice(-4).join(''); }
export function settingsRequestKeyIsSecret(key: string): boolean { const compact = key.toLowerCase().replace(/[^a-z0-9]/g, ''); return settingsCatalog.secret_keys.includes(compact) || settingsCatalog.secret_suffixes.some(suffix => compact.endsWith(suffix)); }
export function redactSettingsRequest(value: Json | undefined, secret = false, depth = 0): Json {
  if (depth > 64) throw new GatewayReadError(413, 'request settings nesting is too deep');
  if (secret && value !== null && value !== undefined && value !== '') return settingsCatalog.redacted_secret;
  if (Array.isArray(value)) return value.map(item => redactSettingsRequest(item, false, depth + 1));
  if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => { return [key, redactSettingsRequest(item, settingsRequestKeyIsSecret(key), depth + 1)]; }));
  return value ?? null;
}
