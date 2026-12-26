import { isDeepStrictEqual } from 'node:util';
import { Configuration } from '../config/index.ts';
import type { ConfigData, ProviderConfig } from '../config/index.ts';
import { decode, object, DecodeError } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { normalizeProxy, validateConfig } from '../config/normalize.ts';
import { stripPythonWhitespace } from '../agent/skills.ts';
import { settingsCatalog, settingsProviderSpec, settingsProviderConnection, settingsRequestKeyIsSecret, redactSettingsRequest } from './settings-provider-metadata.ts';
import type { SettingsProviderSpec } from './settings-provider-metadata.ts';
import { settingsConnectionSpec, settingsDynamicSpec, settingsDynamicConnections } from './settings-models.ts';
import folding from './casefold.json' with { type: 'json' };
import { GatewayReadError } from './reads.ts';
const foldTable: Readonly<Record<string, string>> = folding;
const fold = (value: string) => [...stripPythonWhitespace(value)].map(char => foldTable[char] ?? char).join('');
const fields = { api_key: 'apiKey', api_base: 'apiBase', thinking_style: 'thinkingStyle', region: 'region', profile: 'profile', display_name: 'displayName', use_proxy: 'useProxy', extra_headers: 'extraHeaders', extra_body: 'extraBody', extra_query: 'extraQuery', api: 'api' } as const;
function scalar(value: Json, field: string): string { if (value === null) return ''; if (typeof value !== 'string') throw new GatewayReadError(400, `${field} must be a string`); return stripPythonWhitespace(value); }
function structured(value: Json, field: string): ConfigObject | null { if (value === null || typeof value === 'string' && !stripPythonWhitespace(value)) return null; let result: unknown = value; if (typeof value === 'string') { try { result = JSON.parse(value); } catch { throw new GatewayReadError(400, `${field} must be a JSON object`); } } if (!object(result)) throw new GatewayReadError(400, `${field} must be a JSON object`); return Object.keys(result).length ? result : null; }
function restore(submitted: Json, current: Json | undefined, secret = false, depth = 0): Json {
  if (depth > 64) throw new GatewayReadError(413, 'request settings nesting is too deep');
  if (secret && submitted === settingsCatalog.redacted_secret) return current ?? null;
  if (Array.isArray(submitted)) return submitted.map((item, index) => restore(item, Array.isArray(current) ? current[index] : undefined, false, depth + 1));
  if (object(submitted)) return Object.fromEntries(Object.entries(submitted).map(([key, item]) => [key, restore(item, object(current) && Object.hasOwn(current, key) ? current[key] : undefined, settingsRequestKeyIsSecret(key), depth + 1)]));
  return submitted;
}
function resolve(config: Configuration, name: string): { key: string; spec: SettingsProviderSpec; connection: ProviderConfig } | null {
  const known = settingsProviderSpec(name), connection = known ? settingsProviderConnection(config, known.name) : null;
  if (known && connection) return { key: known.config_key, spec: settingsConnectionSpec(known, connection), connection };
  const custom = settingsDynamicConnections(config).find(item => item.name === name || item.name.replaceAll('-', '_') === name.replaceAll('-', '_'));
  return custom ? { key: custom.name, spec: settingsDynamicSpec(custom.name, custom.connection), connection: custom.connection } : null;
}
function duplicate(config: Configuration, name: string, exclude?: string): boolean {
  const normalized = fold(name);
  for (const spec of settingsCatalog.providers) { if (spec.config_key === exclude) continue; const connection = settingsProviderConnection(config, spec.name); if (connection && fold(settingsConnectionSpec(spec, connection).label) === normalized) return true; }
  return settingsDynamicConnections(config).some(item => item.name !== exclude && fold(settingsDynamicSpec(item.name, item.connection).label) === normalized);
}
function customKey(config: Configuration, name: string): string {
  const slug = stripPythonWhitespace(name).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, ''), raw = `custom-${slug || 'provider'}`, base = raw.length > 56 ? raw.slice(0, 56).replace(/[-_]+$/, '') : raw, existing = new Set(settingsDynamicConnections(config).map(item => item.name.replaceAll('_', '-').toLowerCase()));
  let candidate = base, suffix = 2; while (existing.has(candidate.replaceAll('_', '-').toLowerCase()) || settingsProviderSpec(candidate)) candidate = `${base}-${suffix++}`; return candidate;
}
/** Pure prospective provider edit. Persistence/response projection share the caller's config FIFO. */
export function applySettingsProvider(config: Configuration, action: 'create' | 'update', payload: ConfigObject, options: { environment?: Readonly<Record<string, string | undefined>>; immutableProviders: readonly string[]; allowActiveLabels?: boolean }): { next: Configuration; changed: boolean; createdProvider?: string } {
  const accepted = new Set([...(action === 'create' ? ['name', 'displayName'] : ['provider']), 'api_type', 'apiType', ...Object.keys(fields), ...Object.values(fields)]);
  const unknown = Object.keys(payload).filter(key => !accepted.has(key)).sort(); if (unknown.length) throw new GatewayReadError(400, `Unknown provider setting: ${unknown[0]}`);
  const requested = scalar(payload[action === 'create' ? Object.hasOwn(payload, 'name') ? 'name' : 'displayName' : 'provider'] ?? null, action === 'create' ? 'name' : 'provider');
  if (!requested) throw new GatewayReadError(400, action === 'create' ? 'provider name is required' : 'provider is required');
  if (action === 'create' && [...requested].length > 80) throw new GatewayReadError(400, 'provider name must be 80 characters or fewer');
  const target = action === 'update' ? resolve(config, requested) : null; if (action === 'update' && !target) throw new GatewayReadError(400, 'unknown provider');
  if (Object.hasOwn(payload, 'api_type') || Object.hasOwn(payload, 'apiType')) { const ignored = action === 'update' && target && (Object.hasOwn(payload, 'api') || !target.spec.is_oauth && target.spec.name !== 'openai'); if (!ignored) throw new GatewayReadError(400, 'This client sent the retired apiType setting. Update the client or use the WebUI served by the gateway to save the provider settings.'); }
  const updates: ConfigObject = {};
  for (const [snake, camel] of Object.entries(fields)) {
    const key = Object.hasOwn(payload, snake) ? snake : Object.hasOwn(payload, camel) ? camel : null; if (key === null) continue; const value = payload[key];
    if (['extra_headers', 'extra_body', 'extra_query'].includes(snake)) { const parsed = structured(value, snake); if (target) updates[camel] = restore(parsed, (target.connection as unknown as ConfigObject)[camel]); else { redactSettingsRequest(parsed); updates[camel] = parsed; } }
    else if (snake === 'use_proxy') { const text = typeof value === 'boolean' ? String(value) : typeof value === 'string' ? stripPythonWhitespace(value).toLowerCase() : ''; if (!['true', 'false', '1', '0', 'yes', 'no'].includes(text)) throw new GatewayReadError(400, 'use_proxy must be a boolean'); updates[camel] = ['true', '1', 'yes'].includes(text); }
    else if (snake === 'api') { let api: unknown = value; if (typeof value === 'string') { try { api = value ? JSON.parse(value) : null; } catch { throw new GatewayReadError(400, 'api must declare supportedApis and a preferredApi from that list'); } } if (!isDeepStrictEqual(api, target?.connection.api ?? null)) throw new GatewayReadError(501, 'provider API declaration changes are not implemented'); updates.api = target?.connection.api ?? null; }
    else updates[camel] = scalar(value, snake) || null;
  }
  if (target?.spec.is_oauth && (!Array.isArray(target.spec.row_template.advanced_fields) || !target.spec.row_template.advanced_fields.includes('use_proxy'))) throw new GatewayReadError(400, 'unknown provider');
  const allowed = action === 'create' ? new Set(['apiKey', 'apiBase', 'useProxy', 'extraHeaders', 'extraBody', 'extraQuery', 'thinkingStyle', 'displayName', 'api']) : target!.spec.is_oauth ? new Set(['useProxy', 'extraBody']) : new Set(['apiKey', 'apiBase', ...Object.entries(fields).filter(([snake]) => Array.isArray(target!.spec.row_template.advanced_fields) && target!.spec.row_template.advanced_fields.includes(snake)).map(([, camel]) => camel), ...(target!.spec.is_named_custom ? ['displayName'] : []), ...(target!.spec.row_template.provider_api_configurable ? ['api'] : [])]);
  for (const key of Object.keys(updates).sort()) if (!allowed.has(key)) throw new GatewayReadError(400, target?.spec.is_oauth ? 'OAuth provider only supports use_proxy and extra_body settings' : `${Object.entries(fields).find(([, camel]) => camel === key)?.[0] ?? key} is not supported for ${action === 'create' ? 'a custom provider' : 'this provider'}`);
  if (updates.useProxy === true) { const proxy = config.data.network.proxy; if (!proxy) throw new GatewayReadError(400, 'network proxy is not configured'); const expanded = proxy.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_all, key: string) => options.environment?.[key] ?? ''); try { if (expanded.includes('${') || !normalizeProxy(expanded)) throw new Error(); } catch { throw new GatewayReadError(400, 'network proxy is not configured'); } }
  if (action === 'create') { if (!updates.apiBase) throw new GatewayReadError(400, 'API base is required'); if (duplicate(config, requested)) throw new GatewayReadError(409, 'provider already exists'); updates.displayName = requested; }
  else if (Object.hasOwn(updates, 'displayName')) { const name = typeof updates.displayName === 'string' ? updates.displayName : ''; if (!name) throw new GatewayReadError(400, 'provider name is required'); if ([...name].length > 80) throw new GatewayReadError(400, 'provider name must be 80 characters or fewer'); if (duplicate(config, name, target!.key)) throw new GatewayReadError(409, 'provider already exists'); }
  const raw: unknown = JSON.parse(JSON.stringify(config.data)); if (!object(raw) || !object(raw.providers)) throw new Error('invalid configuration snapshot');
  const key = target?.key ?? customKey(config, requested), candidate = target ? { ...(raw.providers[key] as ConfigObject), ...updates } : updates; Object.defineProperty(raw.providers, key, { value: candidate, enumerable: true, configurable: true, writable: true });
  if (candidate.thinkingStyle !== null && candidate.thinkingStyle !== undefined && candidate.thinkingStyle !== '' && !['thinking_type', 'enable_thinking', 'reasoning_split'].includes(String(candidate.thinkingStyle))) throw new GatewayReadError(400, 'thinking_style is not an allowed option');
  try {
    const decoded = decode(raw); if (!object(decoded)) throw new Error('invalid configuration result'); validateConfig(decoded); const oauthSettings = structuredClone(config.oauthSettings);
    if (['openaiCodex', 'xaiGrok'].includes(key)) oauthSettings[key] = [...new Set([...(oauthSettings[key] ?? []), 'useProxy', 'extraBody'])];
    const next = new Configuration(decoded as ConfigData, config.sourcePath, config.userHome, oauthSettings), current = target?.connection, after = settingsProviderConnection(next, key)!, changed = !isDeepStrictEqual(current, after);
    const withoutLabel = ({ displayName: _label, ...binding }: ProviderConfig) => binding;
    const labelOnly = options.allowActiveLabels === true && target?.spec.is_named_custom && current && isDeepStrictEqual(withoutLabel(current), withoutLabel(after));
    if (changed && options.immutableProviders.includes(key) && !labelOnly) throw new GatewayReadError(501, 'active development provider rebinding is not implemented');
    return { next, changed, ...(action === 'create' ? { createdProvider: key } : {}) };
  } catch (error) { if (error instanceof DecodeError) throw new GatewayReadError(400, error.message); throw error; }
}

export const resolveSettingsProvider = resolve;

export { structured as settingsRequestObject, restore as restoreSettingsRequest };
