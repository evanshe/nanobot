import { createHash } from 'node:crypto';
import { providerProxyAddress } from '../provider/proxy.ts';
import { isHostedSearch } from '../provider/responses.ts';
import type { ChatProviderOptions } from '../provider/chat.ts';
import { ConfigLoadError, resolveConfigEnvVars, Configuration } from '../config/index.ts';
import type { BedrockProviderConfig, ModelPresetConfig, ProviderConfig } from '../config/index.ts';
import { readSessionModelSelection, SessionModelSelectionError } from '../session/model-selection.ts';
import type { ConfigObject } from '../config/decoder.ts';
import folding from './casefold.json' with { type: 'json' };
import { stripPythonWhitespace } from '../agent/skills.ts';
import { automaticResponsesApi } from './settings-model-api.ts';
import { resolveSettingsModelRoute, settingsConnectionSpec, settingsDynamicSpec } from './settings-models.ts';
import { settingsCatalog, settingsProviderConnection, settingsProviderSpec } from './settings-provider-metadata.ts';
import { isOAuthName, oauthEndpoint, oauthServices } from './oauth-contract.ts';
import type { OAuthAccess, OAuthName } from './oauth-contract.ts';
import { GatewayReadError } from './reads.ts';
export type DevelopmentTransportBinding = Readonly<{ providerBase: string; apiKey: string }>;
export type DevelopmentModelBinding = DevelopmentTransportBinding & Readonly<{ additionalBindings?: readonly DevelopmentTransportBinding[]; responses?: boolean; registered?: boolean; oauthProviders?: readonly OAuthAccess[]; providerProxy?: string }>;
export const developmentTransportBindings = (binding: DevelopmentModelBinding): readonly DevelopmentTransportBinding[] => [binding, ...binding.additionalBindings ?? []];
type ModelOptions = { metadata?: ConfigObject; hasMedia?: boolean; environment?: Readonly<Record<string, string | undefined>> };
export type DevelopmentModelSnapshot = Readonly<{ modelName: string; maxTokens: number; temperature: number; contextWindowTokens: number; reasoningEffort?: string; modelPreset: string | null; runtimeId: string; requestApi?: 'responses' | 'chat_completions' | 'anthropic_messages' | 'bedrock_converse'; responsesFallback?: boolean; responsesReplay?: 'plaintext' | 'encrypted' }>;
function resolvedEnvironment(input: Configuration, options: ModelOptions): Configuration {
  try { return resolveConfigEnvVars(input, { ...options.environment }); } catch (error) { if (error instanceof ConfigLoadError) throw new GatewayReadError(400, 'configuration environment reference is not set'); throw error; }
}
type ResolvedRoute = NonNullable<ReturnType<typeof resolveSettingsModelRoute>>;
type WirePlan = { transport: number; options?: ChatProviderOptions; key?: string; oauth?: OAuthName };
type RouteBinding = { index: number; spec: ReturnType<typeof settingsConnectionSpec>; base: string; proxy?: string; oauth?: OAuthName };

function boundConnection(route: ResolvedRoute | null, binding: DevelopmentModelBinding, networkProxy?: string | null): RouteBinding {
  if (!route) throw new GatewayReadError(501, 'model selection is outside the bound development provider');
  const { name, connection } = route, canonical = settingsProviderSpec(name);
  if (canonical && !binding.registered && !['openai', 'custom'].includes(name)) throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
  const spec = canonical ? settingsConnectionSpec(canonical, connection) : settingsDynamicSpec(name, connection);
  let proxy: string | undefined;
  if (connection.useProxy) {
    const enabled = binding.providerProxy && networkProxy ? providerProxyAddress(networkProxy) : undefined;
    const supportsProxy = ['openai_compat', 'anthropic', 'openai_codex', 'xai_grok'].includes(spec.backend);
    if (!supportsProxy || !enabled || enabled !== binding.providerProxy) throw new GatewayReadError(501, 'Provider proxy is outside the approved transport scope.');
    proxy = enabled;
  }
  if (spec.is_oauth) {
    const grant = binding.oauthProviders?.find(candidate => candidate.provider === name);
    if (!binding.registered || !grant || !isOAuthName(name)) throw new GatewayReadError(501, 'unsupported capability: webui.provider-oauth.v1');
    if (connection.apiKey || connection.apiBase || connection.extraHeaders || connection.extraQuery) throw new GatewayReadError(501, 'OAuth models require their approved account transport.');
    return { index: -1, spec, base: oauthEndpoint(grant, oauthServices[name].apiBase), oauth: name, proxy };
  }
  const backends = binding.registered ? ['openai_compat', 'azure_openai', 'anthropic', 'bedrock'] : ['openai_compat', 'azure_openai'];
  if (!backends.includes(spec.backend) || spec.is_oauth || spec.is_transcription_only) throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
  let defaultBase = binding.registered ? spec.default_api_base : '';
  if (spec.backend === 'bedrock') {
    const { region, profile } = connection as BedrockProviderConfig;
    if (profile) throw new GatewayReadError(501, 'Bedrock host profiles are unavailable to the isolated runtime');
    if (region && /^[a-z]{2}(?:-[a-z0-9]+){1,4}-[0-9]+$/u.test(region)) {
      defaultBase = `https://bedrock-runtime.${region}.${region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com'}`;
    }
  }
  const base = (connection.apiBase || defaultBase || '').replace(/\/+$/u, '');
  const key = binding.registered ? connection.apiKey || '' : connection.apiKey;
  const index = developmentTransportBindings(binding).findIndex(transport => base === transport.providerBase.replace(/\/+$/u, '') && key === transport.apiKey);
  if (index < 0) throw new GatewayReadError(501, 'model selection is outside the bound development provider');
  const api = connection.api;
  if (!binding.responses && !binding.registered && api && (!api.supportedApis.includes('chat_completions') || api.preferredApi !== null && api.preferredApi !== 'chat_completions')) throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
  if (!binding.registered && (connection.thinkingStyle || hasOverrides(connection))) throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
  if (binding.registered && !connection.apiKey && (['azure_openai', 'bedrock'].includes(spec.backend) || !(name === 'openai' || spec.is_direct || spec.is_local))) throw new GatewayReadError(400, `No API key configured for provider '${name}'.`);
  return { index, spec, base, proxy };
}

function hasOverrides(overrides: Pick<ProviderConfig, 'extraHeaders' | 'extraBody' | 'extraQuery'>): boolean {
  return [overrides.extraHeaders, overrides.extraBody, overrides.extraQuery].some(value => value && Object.keys(value).length);
}

export function developmentBoundProviderKeys(input: Configuration, binding: DevelopmentModelBinding, options: ModelOptions = {}): readonly string[] {
  const config = resolvedEnvironment(input, options), result: string[] = [];
  for (const name of Object.keys(config.data.providers)) {
    const canonical = settingsCatalog.providers.find(spec => spec.config_key === name);
    const connection = settingsProviderConnection(config, canonical?.name ?? name);
    try { boundConnection(connection ? { name: canonical?.name ?? name, connection } : null, binding, config.data.network.proxy); result.push(name); }
    catch (error) { if (!(error instanceof GatewayReadError)) throw error; }
  }
  return result;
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
  const config = resolvedEnvironment(input, options); if (config.data.agents.defaults.fallbackModels.length) throw new GatewayReadError(501, 'development model fallback chains are not implemented'); return snapshotResolved(config, binding, options).snapshot;
}
function snapshotResolved(config: Configuration, binding: DevelopmentModelBinding, options: ModelOptions, selected?: { name: string; preset: ModelPresetConfig }): { snapshot: DevelopmentModelSnapshot; wire: WirePlan } {
  let local; try { local = readSessionModelSelection(options.metadata ?? {}); } catch (error) { if (error instanceof SessionModelSelectionError) throw new GatewayReadError(400, error.message); throw error; }

  const defaults = config.data.agents.defaults, name = selected?.name ?? (local.basePreset === null ? defaults.modelPreset ?? 'default' : resolveSessionPresetName(config, local.basePreset));
  const preset = selected?.preset ?? selectedPreset(config, name);
  const route = resolveSettingsModelRoute(config, preset), approved = boundConnection(route, binding, config.data.network.proxy);
  if (!binding.registered && route!.name !== 'openai' && preset.model.includes('/') && preset.model.split('/')[0].replaceAll('-', '_').toLowerCase() === route!.name.replaceAll('-', '_').toLowerCase()) throw new GatewayReadError(501, 'custom provider model prefixes are not implemented');
  for (const value of [preset.api]) if (!binding.responses && !binding.registered && value && (!value.supportedApis.includes('chat_completions') || value.preferredApi !== null && value.preferredApi !== 'chat_completions')) throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
  if (approved.spec.backend === 'bedrock' && (preset.extraHeaders && Object.keys(preset.extraHeaders).length || preset.extraQuery && Object.keys(preset.extraQuery).length)) throw new GatewayReadError(400, 'Bedrock model presets support only body overrides');
  if ((preset.codexFastMode !== null || local.codexFastMode !== null) && approved.oauth !== 'openai_codex' ||
      (!binding.registered || approved.spec.backend === 'azure_openai' || approved.oauth === 'github_copilot') && hasOverrides(preset) ||
      approved.oauth && (preset.extraHeaders && Object.keys(preset.extraHeaders).length || preset.extraQuery && Object.keys(preset.extraQuery).length)) throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
  if (!preset.model || stripPythonWhitespace(preset.model) !== preset.model || [...preset.model].length > 256 || /[\x00-\x1f\x7f]/.test(preset.model)) throw new GatewayReadError(400, 'invalid development model name');
  if (options.hasMedia && !preset.supportsImages) throw new GatewayReadError(501, 'selected development model does not support images and image fallback is not implemented');
  const effort = local.reasoningEffort ?? preset.reasoningEffort;
  if (effort !== null && (!effort || [...effort].length > 256 || stripPythonWhitespace(effort) !== effort || /[\x00-\x1f\x7f]/.test(effort))) throw new GatewayReadError(400, 'invalid development reasoning effort');
  const effective = requestOverrides(route!, approved, preset);
  const protocol = binding.responses || binding.registered ? requestProtocol(route!, approved.spec, effective, preset, effort) : {};
  const result = { ...protocol, modelName: preset.model, maxTokens: preset.maxTokens, temperature: preset.temperature, contextWindowTokens: preset.contextWindowTokens, ...(effort === null ? {} : { reasoningEffort: effort }), modelPreset: selected ? selected.name || null : local.basePreset === null ? defaults.modelPreset : name };
  const wire = wirePlan(route!, approved, effective, protocol, binding, preset.model, local.codexFastMode ?? preset.codexFastMode, preset.api === null);
  const runtimeId = 'typescript-development:' + JSON.stringify({ ...result, provider: route!.name, transport: approved.index, ...(wire.key ? { adapter: wire.key } : {}) });
  return { snapshot: Object.freeze({ ...result, runtimeId }), wire };
}

function requestOverrides(route: ResolvedRoute, approved: RouteBinding, preset: ModelPresetConfig): ProviderConfig {
  const { connection } = route, { spec } = approved;
  const headers = new Headers();
  if (spec.name === 'openrouter' || approved.base.toLowerCase().includes('openrouter')) {
    headers.set('http-referer', 'https://github.com/HKUDS/nanobot');
    headers.set('x-openrouter-title', 'nanobot');
    headers.set('x-openrouter-categories', 'cli-agent,personal-agent');
  }
  try {
    for (const source of [Object.fromEntries(spec.default_extra_headers), connection.extraHeaders, preset.extraHeaders]) {
      for (const [key, value] of Object.entries(source ?? {})) {
        const name = key.toLowerCase();
        if (['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'proxy-authorization'].includes(name)) throw new Error('invalid transport header');
        if (name === 'authorization' && value !== `Bearer ${connection.apiKey || 'no-key'}`) throw new Error('invalid transport authorization');
        headers.set(name, value);
      }
    }
  } catch { throw new GatewayReadError(400, 'provider request header conflicts with the bound transport'); }
  const body = { ...connection.extraBody, ...preset.extraBody };
  if (spec.responses?.supports_hosted_web_search === false && Array.isArray(body.tools)) body.tools = body.tools.filter(item => !isHostedSearch(item));
  return { ...connection, apiBase: approved.base, extraHeaders: Object.fromEntries(headers), extraBody: body, extraQuery: { ...connection.extraQuery, ...preset.extraQuery } };
}

function requestProtocol(route: ResolvedRoute, spec: RouteBinding['spec'], connection: ProviderConfig, preset: ModelPresetConfig, effort: string | null): Pick<DevelopmentModelSnapshot, 'requestApi' | 'responsesFallback' | 'responsesReplay'> {
  for (const api of [connection.api, preset.api]) {
    if (api?.supportedApis.some(value => !spec.request_apis.includes(value))) throw new GatewayReadError(400, 'unsupported model API for the bound provider');
  }
  if (connection.api && !spec.row_template.provider_api_configurable) throw new GatewayReadError(400, 'provider does not support connection API declarations');
  if (spec.is_direct && connection.api && preset.api?.supportedApis.some(api => !connection.api!.supportedApis.includes(api))) throw new GatewayReadError(400, 'model API exceeds the bound connection declaration');
  const declared = preset.api ?? connection.api;
  const supported = declared?.supportedApis ?? spec.request_apis;
  const automatic = automaticResponsesApi(spec, connection, preset.model, effort);
  const hosted = Array.isArray(connection.extraBody?.tools) && connection.extraBody.tools.some(isHostedSearch) &&
    supported.includes('responses') && (automatic === 'responses' || Boolean(declared));
  const api = hosted ? 'responses' : declared?.preferredApi ?? (supported.includes(automatic) ? automatic : supported[0]);
  if (api !== 'responses' && api !== 'chat_completions' && api !== 'anthropic_messages' && api !== 'bedrock_converse') throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
  const replay = spec.backend === 'azure_openai' ? 'encrypted' : spec.responses?.reasoning_replay;
  return { requestApi: api, ...(api === 'responses' ? { responsesFallback: !hosted && supported.includes('chat_completions') && (Boolean(declared) || spec.responses?.allows_chat_fallback !== false), responsesReplay: replay === 'none' ? undefined : replay } : {}) };
}

function wirePlan(route: ResolvedRoute, approved: RouteBinding, connection: ProviderConfig, protocol: Pick<DevelopmentModelSnapshot, 'requestApi' | 'responsesFallback' | 'responsesReplay'>, binding: DevelopmentModelBinding, model: string, fast: ModelPresetConfig['codexFastMode'], automaticApi: boolean): WirePlan {
  if (!binding.registered && protocol.requestApi !== 'responses') return { transport: approved.index };
  const spec = approved.spec, azure = spec.backend === 'azure_openai';
  if (approved.oauth) {
    const oauth = approved.oauth;
    const options: ChatProviderOptions = {
      oauth, apiBase: approved.base, proxy: approved.proxy, modelPrefix: [oauth], automaticAccountApi: oauth === 'github_copilot' && automaticApi,
      disableRedirects: true, idleTimeoutMs: 120_000, requestTimeoutMs: 120_000,
      ...(protocol.requestApi === 'responses' ? { responses: {
        fallbackToChat: protocol.responsesFallback === true, reasoningReplay: 'encrypted',
      } } : {}),
      ...(oauth !== 'github_copilot' ? { extraBody: connection.extraBody ? structuredClone(connection.extraBody) : undefined } : {}),
      ...(oauth === 'openai_codex' ? { codexFastMode: fast ?? undefined, nativeCompaction: true } : {}),
    };
    const key = createHash('sha256').update(JSON.stringify([route.name, model, options])).digest('hex');
    return { transport: approved.index, key, options, oauth };
  }
  if (protocol.requestApi === 'anthropic_messages' || protocol.requestApi === 'bedrock_converse') {
    if (!binding.registered) throw new GatewayReadError(501, 'unsupported capability: webui.provider-protocols.v1');
    const native = protocol.requestApi === 'anthropic_messages' ? 'anthropic' : 'bedrock';
    const options: ChatProviderOptions = {
      native, apiBase: approved.base, proxy: approved.proxy, apiKey: route.connection.apiKey || '',
      modelPrefix: native === 'bedrock' ? ['bedrock'] : spec.backend === 'anthropic' ? ['anthropic'] : spec.strip_model_prefix || spec.strip_model_prefixes,
      disableRedirects: true, idleTimeoutMs: 120_000, requestTimeoutMs: 120_000,
      extraBody: connection.extraBody ? structuredClone(connection.extraBody) : undefined,
      ...(native === 'anthropic' ? { extraHeaders: connection.extraHeaders ?? undefined, extraQuery: connection.extraQuery ?? undefined } : {}),
    };
    const key = createHash('sha256').update(JSON.stringify([route.name, approved.index, model, options])).digest('hex');
    options.reasoningOwner = key;
    return { transport: approved.index, key, options };
  }
  const options: ChatProviderOptions = {
    apiBase: approved.base,
    proxy: approved.proxy,
    apiKey: route.connection.apiKey ?? '',
    idleTimeoutMs: 120_000,
    requestTimeoutMs: 120_000,
    disableRedirects: true,
    ...(protocol.requestApi === 'responses' ? { responses: {
      fallbackToChat: protocol.responsesFallback === true,
      reasoningReplay: protocol.responsesReplay,
      reasoningNone: ['deepseek', 'xiaomi_mimo'].includes(spec.name),
    } } : {}),
    ...(binding.registered && !azure ? {
      modelPrefix: spec.strip_model_prefix || spec.strip_model_prefixes,
      compatibility: {
        name: spec.name,
        thinkingStyle: route.connection.thinkingStyle || spec.thinking_style,
        gatewayReasoningStyle: spec.gateway_reasoning_style,
        reasoningRemap: spec.reasoning_effort_remap,
        implicitReasoningModels: spec.implicit_reasoning_models,
        modelOverrides: spec.model_overrides,
        maxCompletionTokens: spec.supports_max_completion_tokens,
        stripHistoryReasoning: spec.strip_history_reasoning_content,
        reasoningAsContent: spec.reasoning_as_content,
        supportsPromptCaching: spec.supports_prompt_caching,
        builtinModels: spec.builtin_models,
        kimi3Models: settingsCatalog.kimi_k3_models,
      },
      openCodeAffinity: /^opencode(?:_|$)/u.test(spec.name) || /(?:^|\.)opencode\.ai$/u.test(new URL(approved.base).hostname),
      extraHeaders: connection.extraHeaders ?? undefined,
      extraBody: connection.extraBody ? structuredClone(connection.extraBody) : undefined,
      extraQuery: connection.extraQuery ?? undefined,
    } : {}),
    ...(azure ? { azure: true } : {}),
    nativeCompaction: azure || Boolean(spec.responses?.supports_native_compaction && (!spec.responses.requires_direct_openai_base || /^https:\/\/api\.openai\.com(?:\/|$)/u.test(approved.base))),
  };
  const key = createHash('sha256').update(JSON.stringify([route.name, approved.index, options])).digest('hex');
  if (protocol.requestApi === 'responses') options.responsesOwner = key;
  return { transport: approved.index, key, options };
}

export type DevelopmentChainCandidate = DevelopmentModelSnapshot & Readonly<{ provider: string; preset: string; supportsImages: boolean }>;
export type DevelopmentModelChainSnapshot = DevelopmentModelSnapshot & Readonly<{ candidates: readonly DevelopmentChainCandidate[] }>;
/** Validate every named/inline candidate against the same already bound provider before persistence or execution. */
export function developmentModelChainSnapshot(input: Configuration, binding: DevelopmentModelBinding, options: ModelOptions = {}): DevelopmentModelChainSnapshot {
  return developmentModelPlan(input, binding, options).snapshot;
}

export function developmentModelPlan(input: Configuration, binding: DevelopmentModelBinding, options: ModelOptions = {}): { snapshot: DevelopmentModelChainSnapshot; wire: readonly WirePlan[] } {
  const config = resolvedEnvironment(input, options), defaults = config.data.agents.defaults;
  if (defaults.fallbackModels.length > 31) throw new GatewayReadError(413, 'development fallback chain exceeds thirty-two models');
  const { snapshot: primary, wire: primaryWire } = snapshotResolved(config, binding, { ...options, hasMedia: defaults.fallbackModels.length ? false : options.hasMedia }), primaryPreset = selectedPreset(config, primary.modelPreset ?? 'default');
  const wire = [primaryWire];
  const candidates: DevelopmentChainCandidate[] = [{ ...primary, provider: resolveSettingsModelRoute(config, primaryPreset)!.name, preset: primary.modelPreset ?? '', supportsImages: primaryPreset.supportsImages }];
  for (const fallback of defaults.fallbackModels) {
    let name: string, preset: ModelPresetConfig;
    if (typeof fallback === 'string') { if (!Object.hasOwn(config.data.modelPresets, fallback)) throw new GatewayReadError(400, 'unknown model preset'); name = fallback; preset = config.data.modelPresets[fallback]; }
    else { name = ''; preset = { model: fallback.model, provider: fallback.provider, supportsImages: fallback.supportsImages, maxTokens: fallback.maxTokens ?? primaryPreset.maxTokens, contextWindowTokens: fallback.contextWindowTokens ?? primaryPreset.contextWindowTokens, temperature: fallback.temperature ?? primaryPreset.temperature, reasoningEffort: fallback.reasoningEffort, api: fallback.api, extraHeaders: fallback.extraHeaders, extraBody: fallback.extraBody, extraQuery: fallback.extraQuery, codexFastMode: null }; }
    const next = snapshotResolved(config, binding, {}, { name, preset }); wire.push(next.wire); candidates.push({ ...next.snapshot, provider: resolveSettingsModelRoute(config, preset)!.name, preset: name, supportsImages: preset.supportsImages });
  }
  if (candidates.some(candidate => !Number.isSafeInteger(candidate.maxTokens) || candidate.maxTokens <= 0 || !Number.isSafeInteger(candidate.contextWindowTokens) || candidate.contextWindowTokens <= 0)) throw new GatewayReadError(400, 'invalid development generation budget');
  if (options.hasMedia && !candidates.some(candidate => candidate.supportsImages)) throw new GatewayReadError(501, 'selected development models do not support images');
  const frozen = Object.freeze(candidates.map(candidate => Object.freeze(candidate))), contextWindowTokens = Math.min(...candidates.map(candidate => candidate.contextWindowTokens));
  return { snapshot: Object.freeze({ ...primary, contextWindowTokens, runtimeId: candidates.length === 1 ? primary.runtimeId : 'typescript-development-chain:' + JSON.stringify(frozen), candidates: frozen }), wire };
}
