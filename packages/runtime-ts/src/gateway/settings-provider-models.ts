import type { DevelopmentTransportBinding } from './development-model.ts';
import type { GatewayProviderOAuth } from './provider-oauth.ts';
import { ProviderProxy, providerProxyAddress } from '../provider/proxy.ts';
import { ScopedHttpClient } from '../execution/http.ts';
import type { Configuration } from '../config/index.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { object } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../agent/skills.ts';
import { resolveEnvRefs } from '../config/index.ts';
import { automaticResponsesApi as resolveCatalogProtocol } from './settings-model-api.ts';
import { resolveSettingsProvider } from './settings-providers.ts';
import { settingsProviderSpec } from './settings-provider-metadata.ts';
import type { SettingsProviderSpec, SettingsOAuthStatus } from './settings-provider-metadata.ts';
import { GatewayReadError } from './reads.ts';
const truthy = (value: Json | undefined): boolean => Array.isArray(value) ? value.length > 0 : object(value) ? Object.keys(value).length > 0 : Boolean(value);
const positive = (value: Json | undefined): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
function strings(value: Json | undefined): string[] | null { return Array.isArray(value) && value.every(item => typeof item === 'string') ? [...new Set(value.map(item => stripPythonWhitespace(item as string)).filter(Boolean))] : null; }
function isoDate(value: string): string | null {
  let date = stripPythonWhitespace(value); const week = /^(\d{4})-W(\d{2})(?:-([1-7]))?$/.exec(date) ?? /^(\d{4})W(\d{2})([1-7])?$/.exec(date);
  if (week) { const year = Number(week[1]), number = Number(week[2]); if (!year || number < 1 || number > 53) return null; const first = new Date(`${week[1]}-01-04T00:00:00Z`); first.setUTCDate(first.getUTCDate() - ((first.getUTCDay() + 6) % 7) + (number - 1) * 7 + Number(week[3] || '1') - 1); const thursday = new Date(first); thursday.setUTCDate(thursday.getUTCDate() + 3 - ((thursday.getUTCDay() + 6) % 7)); if (thursday.getUTCFullYear() !== year) return null; date = first.toISOString().slice(0, 10); }
  if (/^\d{8}$/.test(date)) date = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000-')) return null;
  const parsed = new Date(date + 'T00:00:00Z'); return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}
function rows(body: Json, spec: SettingsProviderSpec): ConfigObject[] {
  const raw = object(body) ? body.data : body; if (!Array.isArray(raw)) return [];
  if (raw.length > 2000) throw new GatewayReadError(413, 'model catalog has too many rows');
  const result: ConfigObject[] = [], seen = new Set<string>(), today = new Date().toISOString().slice(0, 10);
  for (const item of raw) {
    const row = object(item) ? item : {}, shutdown = typeof row.shutdown_date === 'string' ? isoDate(row.shutdown_date) : null;
    if (shutdown && shutdown <= today) continue;
    const id = typeof item === 'string' ? stripPythonWhitespace(item) : ['id', 'name', 'model'].map(key => row[key]).find(value => typeof value === 'string' && stripPythonWhitespace(value));
    if (typeof id !== 'string' || !stripPythonWhitespace(id) || seen.has(stripPythonWhitespace(id))) continue;
    const name = stripPythonWhitespace(id); seen.add(name);
    const metadata = spec.builtin_models.find(model => String(model.id).toLowerCase() === name.toLowerCase().split('/').at(-1) || Array.isArray(model.aliases) && model.aliases.includes(name.toLowerCase().split('/').at(-1)!));
    let context: number | null = null;
    for (const key of ['context_window', 'context_length', 'max_context_length', 'max_model_len', 'max_input_tokens']) { const value = row[key]; context = positive(value) ?? (typeof value === 'number' && Number.isFinite(value) && value > 0 ? positive(Math.trunc(value)) : null); if (context !== null) break; }
    context ??= positive(metadata?.context_window);
    const label = [row.display_name, row.label, row.name].find(truthy), owner = [row.owned_by, row.owner, row.organization].find(truthy);
    const output: ConfigObject = { id: name, label: typeof label === 'string' && stripPythonWhitespace(label) && stripPythonWhitespace(label) !== name ? stripPythonWhitespace(label) : null, owned_by: typeof owner === 'string' && stripPythonWhitespace(owner) ? stripPythonWhitespace(owner) : null, context_window: context };
    const maxOutput = positive(row.max_output_tokens) ?? positive(metadata?.max_output_tokens); if (maxOutput !== null) output.max_output_tokens = maxOutput;
    for (const key of ['input_modalities', 'output_modalities']) { const values = strings(row[key]) ?? (Array.isArray(metadata?.[key]) && metadata[key].length ? strings(metadata[key]) : null); if (values !== null) output[key] = values; }
    const effort = object(row.effort) ? row.effort : {}, submitted = strings(effort.supported_levels), defaults = strings(metadata?.reasoning_efforts), supported = submitted ?? (defaults?.length ? defaults : null);
    let defaultEffort = typeof effort.default_level === 'string' ? stripPythonWhitespace(effort.default_level) : null;
    if (supported !== null) { if (submitted && defaults?.includes('none') && !supported.includes('none')) supported.unshift('none'); if (metadata && !supported.includes(defaultEffort || '')) defaultEffort = typeof metadata.default_reasoning_effort === 'string' ? metadata.default_reasoning_effort : null; output.reasoning_efforts = supported; if (defaultEffort && supported.includes(defaultEffort)) output.default_reasoning_effort = defaultEffort; }
    if (typeof row.description === 'string' && stripPythonWhitespace(row.description)) output.description = stripPythonWhitespace(row.description);
    result.push(output);
  }
  return result;
}
function approvedBase(raw: string): string {
  const url = new URL(raw), loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash || /[\x00-\x20\x7f]/.test(raw)) throw new TypeError('model catalog authority requires HTTPS or an explicit HTTP loopback endpoint');
  return url.href.replace(/\/+$/, '');
}
async function load(client: ScopedHttpClient, url: URL, headers: Record<string, string>, signal: AbortSignal): Promise<{ status: number; body: Json }> {
  try {
    const response = await client.get(url.href, { headers, signal, timeoutMs: 10000, maxBytes: 1024 * 1024, allowLoopback: url.protocol === 'http:', followRedirects: false, skipBodyForStatus: [301, 302, 303, 307, 308, 401, 403, 429, 500, 502, 503] });
    return { status: response.status, body: response.status >= 200 && response.status < 300 ? JSON.parse(response.body.toString('utf8')) : null };
  } catch (error) { if (error instanceof RangeError) throw new GatewayReadError(413, 'model catalog response is too large'); throw error; }
}
/** Advisory catalogs; only constructor-issued endpoint authority permits direct discovery requests. */
export class GatewayProviderModels {
  readonly #oauth?: GatewayProviderOAuth;
  readonly #proxy?: { address: string; transport: ProviderProxy };
  readonly #client = new ScopedHttpClient(); readonly #bindings: readonly DevelopmentTransportBinding[]; readonly #environment: Readonly<Record<string, string | undefined>>; readonly #pending = new Map<Promise<ConfigObject>, AbortController>(); #closed = false;
  constructor(options: { oauth?: GatewayProviderOAuth; providerProxy?: string; bindings?: readonly DevelopmentTransportBinding[]; environment: Readonly<Record<string, string | undefined>> }) { if ((options.bindings?.length ?? 0) > 32) throw new TypeError('at most thirty-two approved model catalog endpoints are allowed'); this.#bindings = (options.bindings ?? []).map(binding => ({ providerBase: approvedBase(binding.providerBase), apiKey: binding.apiKey })); this.#environment = Object.freeze({ ...options.environment }); this.#oauth = options.oauth; if (options.providerProxy) this.#proxy = { address: options.providerProxy, transport: new ProviderProxy(options.providerProxy) }; }
  read(config: Configuration, query: URLSearchParams, external?: AbortSignal, oauthStatus?: (spec: SettingsProviderSpec) => SettingsOAuthStatus): Promise<ConfigObject> {
    if (this.#closed) return Promise.reject(new GatewayReadError(503, 'model catalog owner is closing')); if (this.#pending.size >= 4) return Promise.reject(new GatewayReadError(503, 'too many model catalog requests'));
    query = new URLSearchParams(query);
    const controller = new AbortController(), abort = () => controller.abort(external?.reason); if (external?.aborted) abort(); else external?.addEventListener('abort', abort, { once: true });
    const task = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return this.#read(config, query, controller.signal, oauthStatus); }).then(result => { controller.signal.throwIfAborted(); return result; }).finally(() => { external?.removeEventListener('abort', abort); this.#pending.delete(task); }); this.#pending.set(task, controller); return task;
  }
  async #read(config: Configuration, query: URLSearchParams, signal: AbortSignal, oauthStatus?: (spec: SettingsProviderSpec) => SettingsOAuthStatus): Promise<ConfigObject> {
    const name = stripPythonWhitespace(query.get('provider') || ''); if (!name) throw new GatewayReadError(400, 'provider is required'); if (name.length > 256) throw new GatewayReadError(413, 'provider name is too large');
    const resolved = resolveSettingsProvider(config, name); if (!resolved) throw new GatewayReadError(400, 'unknown provider'); const { spec, key, connection } = resolved;
    const kind = spec.model_catalog !== 'auto' ? spec.model_catalog : spec.is_transcription_only || spec.is_oauth || spec.backend !== 'openai_compat' && spec.name !== 'minimax_anthropic' ? 'unsupported' : spec.is_local ? 'local' : spec.is_direct ? 'custom' : spec.is_gateway ? 'catalog' : 'official';
    const base: ConfigObject = { provider: settingsProviderSpec(name) ? spec.name : key, label: spec.label, catalog_kind: kind, models: [], model_count: 0, message: null, fetched_at: Date.now() / 1000 };
    if (kind === 'unsupported') return { ...base, status: 'unsupported', message: 'Model list is not available for this provider. Type a model ID manually.' };
    if (kind === 'builtin') { const models = spec.builtin_models.map(model => ({ id: model.id, label: model.label || null, description: model.description || null, owned_by: spec.label, context_window: model.context_window })); return { ...base, status: 'available', models, model_count: models.length }; }
    if (kind === 'hybrid') {
      const oauth = this.#oauth;
      if (oauth?.has(spec.name) && oauthStatus?.(spec).configured) {
        try {
          const refresh = ['1', 'true'].includes(query.get('refresh') ?? '');
          const network = resolveEnvRefs(config.data.network.proxy ?? '', { ...this.#environment });
          const proxy = connection.useProxy ? oauth.approvedProxy(spec.name, typeof network === 'string' ? network : null) : undefined;
          const discovered = await oauth.catalog(spec.name, signal, refresh, proxy);
          const rowsWithMetadata = discovered.value.flatMap(item => {
            const id = spec.name === 'openai_codex' ? item.slug ?? item.id : item.id ?? item.slug ?? item.name;
            if (typeof id !== 'string' || !id) return [];
            if (spec.name === 'github_copilot') {
              if (item.model_picker_enabled !== true || object(item.policy) && item.policy.state === 'disabled') return [];
              if (Array.isArray(item.supported_endpoints) && !item.supported_endpoints.some(value => value === '/responses' || value === '/chat/completions')) return [];
            }
            if (spec.name === 'openai_codex' && ['hide', 'none'].includes(String(item.visibility))) return [];
            const capabilities = object(item.capabilities) ? item.capabilities : {};
            const limits = object(capabilities.limits) ? capabilities.limits : {};
            const supports = object(capabilities.supports) ? capabilities.supports : {};
            const prefix = spec.name.replaceAll('_', '-');
            const key = id.startsWith(prefix + '/') ? id : prefix + '/' + id;
            return [{
              ...item, id: key, display_name: item.display_name ?? item.title ?? item.label ?? item.name,
              context_window: item.context_window ?? limits.max_context_window_tokens ?? null,
              owned_by: item.owned_by ?? spec.label,
              effort: item.effort ?? {
                supported_levels: Array.isArray(item.supported_reasoning_levels)
                  ? item.supported_reasoning_levels.map(level => object(level) ? level.effort ?? null : level)
                  : item.reasoning_efforts ?? supports.reasoning_effort ?? null,
              },
            }];
          });
          const models = rows({ data: rowsWithMetadata }, spec).map(model => {
            if (spec.name !== 'github_copilot') return model;
            const automatic = resolveCatalogProtocol(spec, connection, String(model.id), null), declared = oauth.copilotModelApi(String(model.id), automatic);
            const apis = declared?.api === 'responses' ? ['responses', ...(declared.fallbackToChat ? ['chat_completions'] : [])] : ['chat_completions'];
            return declared ? { ...model, api: { supported_apis: apis, preferred_api: declared.api } } : model;
          });
          if (models.length) return { ...base, status: 'available', source: discovered.source, models, model_count: models.length };
        } catch (error) { if (signal.aborted) throw error; }
      }
      const models = spec.builtin_models.map(model => ({ id: model.id, label: model.label || null, description: model.description || null, owned_by: model.owned_by || spec.label, context_window: model.context_window, reasoning_efforts: Array.isArray(model.reasoning_efforts) ? [...model.reasoning_efforts] : [], supports_backend_search: model.supports_backend_search === true, ...(object(model.api) ? { api: { supported_apis: model.api.supported_apis, preferred_api: model.api.preferred_api } } : {}) }));
      return { ...base, status: 'available', source: 'fallback', error_kind: oauthStatus?.(spec).configured ? 'unavailable' : 'auth_required', models, model_count: models.length, message: 'Could not load the online model list; showing built-in fallback models.' };
    }
    const expand = (value: string | null) => stripPythonWhitespace(String(resolveEnvRefs(value ?? '', { ...this.#environment }))) || null;
    const apiBase = expand(connection.apiBase) || spec.default_api_base || (spec.name === 'openai' ? 'https://api.openai.com/v1' : ''); if (!apiBase) return { ...base, status: 'missing_api_base', message: 'Configure an API base URL to load models.' };
    const apiKey = expand(connection.apiKey); if (!(spec.name === 'azure_openai' || spec.is_oauth || spec.is_local || spec.is_direct) && !apiKey) return { ...base, status: 'not_configured', message: 'Configure this provider before loading models.' };
    let authorized: string; try { authorized = approvedBase(apiBase); } catch { throw new GatewayReadError(501, 'model catalog endpoint is outside approved endpoint authority'); }
    if (!this.#bindings.some(binding => binding.providerBase === authorized && binding.apiKey === (apiKey ?? ''))) throw new GatewayReadError(501, 'model catalog endpoint is outside approved endpoint authority');
    const network = resolveEnvRefs(config.data.network.proxy ?? '', { ...this.#environment });
    const selectedProxy = connection.useProxy && typeof network === 'string' && network ? providerProxyAddress(network) : undefined;
    if (connection.useProxy && (!this.#proxy || selectedProxy !== this.#proxy.address)) throw new GatewayReadError(501, 'Provider proxy is outside the approved transport scope.');
    const headers: Record<string, string> = { Accept: 'application/json' }; if (apiKey) headers[spec.name === 'minimax_anthropic' ? 'X-Api-Key' : 'Authorization'] = spec.name === 'minimax_anthropic' ? apiKey : `Bearer ${apiKey}`;
    const url = new URL(authorized + (spec.name === 'minimax_anthropic' && !authorized.endsWith('/v1') ? '/v1/models' : '/models'));
    try { const result = connection.useProxy ? await this.#loadProxy(url, headers, signal) : await load(this.#client, url, headers, signal); signal.throwIfAborted(); if ([401, 403].includes(result.status)) return { ...base, status: 'not_configured', message: 'The provider rejected the configured credential.' }; if (result.status < 200 || result.status >= 300) return { ...base, status: 'error', message: `Model list request failed with HTTP ${result.status}.` }; const models = rows(result.body, spec); return { ...base, status: 'available', models, model_count: models.length }; }
    catch (error) { if (signal.aborted || error instanceof GatewayReadError) throw error; return { ...base, status: 'error', message: 'Could not load models: local catalog request failed.' }; }
  }
  async #loadProxy(url: URL, headers: Record<string, string>, signal: AbortSignal): Promise<{ status: number; body: Json }> {
    const active = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const response = await this.#proxy!.transport.fetch(url, { method: 'GET', headers: new Headers(headers), signal: active });
    if (!response.ok || !response.body) { await response.body?.cancel(); return { status: response.status, body: null }; }
    const stream = response.body.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await stream.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > 1024 * 1024) throw new GatewayReadError(413, 'model catalog response is too large');
        chunks.push(chunk.value);
      }
    } finally { await stream.cancel(); stream.releaseLock(); }
    return { status: response.status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json };
  }
  async close(): Promise<void> { this.#closed = true; this.#client.close(); this.#proxy?.transport.close(); for (const controller of this.#pending.values()) controller.abort(); await Promise.allSettled(this.#pending.keys()); }
}
