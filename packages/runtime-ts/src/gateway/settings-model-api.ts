import { ConfigLoadError, resolveConfigEnvVars } from '../config/index.ts';
import type { Configuration, ModelPresetConfig, ProviderConfig } from '../config/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { object } from '../config/decoder.ts';
import { normalizeProxy } from '../config/normalize.ts';
import { stripPythonWhitespace } from '../agent/skills.ts';
import { resolveSettingsModelRoute, settingsConnectionSpec, settingsDynamicSpec } from './settings-models.ts';
import { settingsProviderName, settingsProviderSpec } from './settings-provider-metadata.ts';
import type { SettingsProviderSpec, SettingsResponses } from './settings-provider-metadata.ts';
import { GatewayReadError } from './reads.ts';
function baseIdentity(base: string): string {
  try { const parsed = new URL(stripPythonWhitespace(base)); return JSON.stringify([parsed.protocol, parsed.hostname.toLowerCase(), parsed.port || (parsed.protocol === 'http:' ? '80' : parsed.protocol === 'https:' ? '443' : ''), parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')]); }
  catch { throw new GatewayReadError(400, 'invalid provider API base'); }
}
function matches(responses: SettingsResponses, model: string, base?: string): boolean {
  const lower = model.toLowerCase(), wire = lower.split('/').at(-1)!;
  const models = [...responses.models, ...responses.endpoint_models.filter(([endpoint]) => base === undefined || baseIdentity(base) === baseIdentity(endpoint)).flatMap(([, models]) => models)];
  return models.some(name => lower === name.toLowerCase() || lower.endsWith('/' + name.toLowerCase())) || responses.model_prefixes.some(prefix => wire.startsWith(prefix.toLowerCase()));
}
/** Preview only: no provider client, account lookup, model discovery or circuit-breaker access. */
export function settingsModelApi(input: Configuration, query: URLSearchParams, environment: Readonly<Record<string, string | undefined>>, copilot?: (model: string, automatic: 'responses' | 'chat_completions') => { api: string } | undefined): ConfigObject {
  const model = stripPythonWhitespace(query.get('model') || ''), provider = stripPythonWhitespace(query.get('provider') || 'auto'), reasoning = stripPythonWhitespace(query.get('reasoning_effort') || '') || null;
  if (!model) throw new GatewayReadError(400, 'model is required');
  if (model.length > 4096 || provider.length > 256 || (reasoning?.length ?? 0) > 256) throw new GatewayReadError(413, 'model API query is too large');
  let config: Configuration; try { config = resolveConfigEnvVars(input, { ...environment }); } catch (error) { if (error instanceof ConfigLoadError) throw new GatewayReadError(400, 'configuration environment reference is not set'); throw error; }
  const preset: ModelPresetConfig = { model, provider, reasoningEffort: reasoning, supportsImages: true, maxTokens: config.data.agents.defaults.maxTokens, contextWindowTokens: config.data.agents.defaults.contextWindowTokens, temperature: config.data.agents.defaults.temperature, api: null, codexFastMode: null, extraHeaders: null, extraBody: null, extraQuery: null }, route = resolveSettingsModelRoute(config, preset);
  if (!route) throw new GatewayReadError(400, `No provider is configured for model '${model}'.`);
  const connection = route.connection, canonical = settingsProviderSpec(route.name), spec = canonical ? settingsConnectionSpec(canonical, connection) : settingsDynamicSpec(route.name, connection);
  if (!canonical && !connection.apiBase) throw new GatewayReadError(400, `Provider '${route.name}' requires api_base in config.`);
  if (spec.is_transcription_only) throw new GatewayReadError(400, `Provider '${route.name}' only supports transcription.`);
  const declared = connection.api;
  if (declared) {
    if (!spec.row_template.provider_api_configurable) throw new GatewayReadError(400, `Provider '${spec.name}' does not support connection API declarations.`);
    const unsupported = declared.supportedApis.filter(api => !spec.request_apis.includes(api)).sort();
    if (unsupported.length) throw new GatewayReadError(400, `Provider '${spec.label}' does not support ${unsupported.join(', ')}. Available request APIs: ${spec.request_apis.join(', ')}.`);
  }
  const backend = declared?.preferredApi === 'anthropic_messages' ? 'anthropic' : spec.backend;
  if (connection.useProxy) {
    if (!['openai_compat', 'openai_codex', 'xai_grok', 'anthropic'].includes(backend)) throw new GatewayReadError(400, `providers.${route.name}.use_proxy is only supported for OpenAI-compatible providers, Anthropic Messages, OpenAI Codex, and xAI Grok.`);
    if (!config.data.network.proxy || !normalizeProxy(config.data.network.proxy)) throw new GatewayReadError(400, 'Configure the shared proxy in Advanced before enabling it');
  }
  if (backend === 'azure_openai' && !connection.apiBase) throw new GatewayReadError(400, 'Azure OpenAI requires api_base in config.');
  if (['anthropic', 'openai_compat'].includes(backend) && spec.is_direct && !spec.default_api_base && !connection.apiBase) throw new GatewayReadError(400, `Provider '${route.name}' requires api_base in config.`);
  if (['anthropic', 'openai_compat'].includes(backend) && !(backend === 'openai_compat' && model.startsWith('bedrock/')) && !connection.apiKey && !(spec.is_oauth || spec.is_local || spec.is_direct)) throw new GatewayReadError(400, `No API key configured for provider '${route.name}'.`);
  const result = (api: string): ConfigObject => ({ provider: route.name, api });
  if (declared?.preferredApi) return result(declared.preferredApi);
  if (spec.request_apis.length === 1) return result(spec.request_apis[0]);
  const automatic = automaticResponsesApi(spec, connection, model, reasoning);
  return result(spec.name === 'github_copilot' ? copilot?.(model, automatic)?.api ?? automatic : automatic);
}

/** Shared automatic Chat/Responses routing for metadata and admitted transports. */
export function automaticResponsesApi(spec: SettingsProviderSpec, connection: ProviderConfig, model: string, reasoning: string | null): 'responses' | 'chat_completions' {
  // Online OAuth catalogs are not composed here, so this process owns no discovered Copilot cache.
  // Resolve the same curated automatic API used by Source on a fresh/cold account cache.
  const responses = spec.responses; if (!responses) return 'chat_completions';
  let wire = model;
  if (model.includes('/')) { const [prefix, ...rest] = model.split('/'); if (spec.strip_model_prefix) wire = model.split('/').at(-1)!; else if (spec.strip_model_prefixes.some(value => settingsProviderName(value) === settingsProviderName(prefix))) wire = rest.join('/'); }
  const tools = connection.extraBody?.tools, hosted = Array.isArray(tools) && tools.some(tool => object(tool) && typeof tool.type === 'string' && (tool.type === 'web_search' || tool.type.startsWith('web_search_')));
  if (responses.supports_hosted_web_search && hosted && (responses.route_reasoning || matches(responses, wire))) return 'responses';
  const base = connection.apiBase || spec.default_api_base || undefined, lowerBase = stripPythonWhitespace(base || '').toLowerCase().replace(/\/+$/, '');
  if (responses.requires_direct_openai_base && lowerBase && !(lowerBase.includes('api.openai.com') && !lowerBase.includes('openrouter'))) return 'chat_completions';
  return matches(responses, wire, base) || responses.route_reasoning && Boolean(reasoning && reasoning.toLowerCase() !== 'none') ? 'responses' : 'chat_completions';
}
