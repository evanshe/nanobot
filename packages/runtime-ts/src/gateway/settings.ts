import type { GatewayChannelSettings } from './channel-settings.ts';
import type { ChannelState } from './channels.ts';
import { CLI_EXECUTION_CAPABILITY, mutationExecutionCapability, runtimeActivationCapability } from '../../../client-events/message-capabilities.mts';
import { stripPythonWhitespace } from '../python-text.ts';
import { settingsProviderConnection, settingsProviderSpec } from './settings-provider-metadata.ts';
import { isOAuthName } from './oauth-contract.ts';
import type { GatewayProviderOAuth } from './provider-oauth.ts';
import { GatewayOAuthMetadata } from './oauth-metadata.ts';
import type { GatewayOAuthMetadataOptions } from './oauth-metadata.ts';
import { GatewayReleaseMetadata } from './release-metadata.ts';
import type { GatewayReleaseMetadataOptions } from './release-metadata.ts';
import { settingsFeatures, overlayFeatureRuntime } from './settings-features.ts';
import { gatewayInstallation } from './installation.ts';
import type { GatewayInstallation } from './installation.ts';
import { GatewayCliCatalog } from './cli-catalog.ts';
import type { GatewayCliCatalogOptions } from './cli-catalog.ts';
import { updateMcpConfiguration } from './settings-mcp-update.ts';
import type { GatewayCliAppsRuntime } from './cli-apps-runtime.ts';
import type { GatewayAgentPlugins } from './agent-plugins.ts';
import type { GatewayMcpRuntime } from './mcp-runtime.ts';
import type { McpConfigurationAction } from './settings-mcp-update.ts';
import runtimePaths from './runtime-settings.json' with { type: 'json' };
import { updateServiceSettings } from './settings-services.ts';
import type { GatewayUsageLedger } from './usage-ledger.ts';
import { updateNetworkSafetySettings } from './settings-network-safety.ts';
import { updateTranscriptionSettings } from './settings-transcription.ts';
import { GatewayBackground } from './background.ts';
import { isDeepStrictEqual } from 'node:util';
import { settingsBackgroundStyle, saveSettingsBackgroundStyle } from './settings-background.ts';
import { settingsPairing, mutateSettingsPairing } from './settings-pairing.ts';
import { settingsCliApps } from './settings-cli.ts';
import { settingsMcpPresets } from './settings-mcp.ts';
import { resolveConfigEnvVars, saveConfig } from '../config/index.ts';
import { updateSettingsAgent } from './settings-agent-update.ts';
import { updateSettingsModelOrder } from './settings-model-order.ts';
import { deleteSettingsModel } from './settings-model-delete.ts';
import { createSettingsModel } from './settings-model-create.ts';
import { updateSettingsModel } from './settings-model-update.ts';
import { migrateSettingsModels } from './settings-model-migration.ts';
import { developmentModelSnapshot } from './development-model.ts';
import type { DevelopmentModelRuntime } from './development-model-runtime.ts';
import type { DevelopmentModelBinding, DevelopmentTransportBinding } from './development-model.ts';
import { GatewayProviderModels } from './settings-provider-models.ts';
import { settingsModelApi } from './settings-model-api.ts';
import { applySettingsProvider } from './settings-providers.ts';
import type { SessionState } from '../session/state.ts';
import type { Configuration } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
import { GatewayRuntimeSettings } from './runtime-settings.ts';
import { GatewayConfiguration } from './configuration.ts';
import type { GatewayWorkspaces } from './workspaces.ts';
import { settingsModelsPayload } from './settings-models.ts';
import { settingsCapabilitiesPayload } from './settings-capabilities.ts';
import { settingsSystemPayload } from './settings-system.ts';
function activeSnapshot(config: Configuration, activeProviderKeys?: readonly string[], liveModels = false, liveChains = false, liveTranscription = false, channelSettings?: GatewayChannelSettings, liveWebsocketAddress = false, liveMcp = false, liveCli = false): ConfigObject {
  const value: unknown = JSON.parse(JSON.stringify(config.data)); if (!object(value) || !object(value.agents) || !object(value.agents.defaults)) throw new Error('invalid settings snapshot');
  // The existing skills owner applies this field immediately to ContextBuilder.
  delete value.agents.defaults.disabledSkills;
  if (liveTranscription) delete value.transcription;
  if (liveMcp && object(value.tools)) delete value.tools.mcpServers;
  if (liveCli && object(value.tools) && object(value.tools.cliApps)) delete value.tools.cliApps.enable;
  if (object(value.channels)) {
    // Granted channels apply settings through their live manager and take connection authority from the profile.
    for (const name of Object.keys(value.channels)) if (channelSettings?.has(name)) delete value.channels[name];
    if (liveWebsocketAddress && object(value.channels.websocket)) {
      delete value.channels.websocket.host;
      delete value.channels.websocket.port;
    }
  }
  if (liveModels) { for (const field of ['model', 'provider', 'modelPreset', 'maxTokens', 'temperature', 'contextWindowTokens', 'reasoningEffort', 'supportsImages', 'api']) delete value.agents.defaults[field]; delete value.modelPresets; if (object(value.agents.defaults.dream) && value.agents.defaults.dream.enabled === false) delete value.agents.defaults.dream.modelOverride; }
  if (liveChains) delete value.agents.defaults.fallbackModels;
  if (activeProviderKeys && object(value.providers)) { const providers = value.providers; value.providers = Object.fromEntries(activeProviderKeys.filter(key => Object.hasOwn(providers, key)).map(key => [key, providers[key]])); }
  return value;
}
const deferredRuntimeFields = new Set(['agents.defaults.langfuse_enabled', 'agents.defaults.dream.enabled', 'gateway.host', 'gateway.port', 'tools.exec.enable', 'tools.file.enable', 'tools.my.enable', 'tools.cli_apps.enable', 'tools.web.enable', 'tools.webui_allow_remote_package_install']);
const developmentRuntimeFields = new Set(runtimePaths.filter(path => !deferredRuntimeFields.has(path)));
const restartBehavior: ConfigObject = { appearance: 'none', models: 'none', providers: 'none', runtime: 'engineRestart', browser: 'engineRestart', image: 'engineRestart', apps: 'engineRestart', advanced: 'appRestart' };
type SettingsOptions = { cliRuntime?: GatewayCliAppsRuntime; agentPlugins?: GatewayAgentPlugins; mcpRuntime?: GatewayMcpRuntime; channelSettings?: GatewayChannelSettings; liveWebsocketAddress?: boolean; channelState?: (name: string) => ChannelState | undefined; dreamSupported?: boolean; providerProxy?: string; oauth?: GatewayProviderOAuth; oauthMetadata?: GatewayOAuthMetadataOptions; listenerHosts?: readonly string[]; releaseMetadata?: GatewayReleaseMetadataOptions; installation?: unknown; cliCatalog?: GatewayCliCatalogOptions; scopedHttpTools?: boolean; scopedExecTools?: boolean; scopedFileTools?: boolean; authorizeCommand?: (path: string) => Promise<void>; mcpCommandPath?: string; authorizeRead?: (path: string) => Promise<void>; onPairingChanged?: () => void; usageLedger?: GatewayUsageLedger; transcriptionUpdates?: boolean; onRuntimeModelChanged?: (model: string, preset: string | null) => void; version: string; background?: GatewayBackground; commit?: string | null; workspaces?: GatewayWorkspaces; developmentRuntimeUpdates?: boolean; developmentProviderUpdates?: boolean; activeProviderKeys?: readonly string[]; modelCatalogBindings?: readonly DevelopmentTransportBinding[]; developmentModelBinding?: DevelopmentModelBinding; developmentModelRuntime?: DevelopmentModelRuntime; modelReferences?: Pick<SessionState, 'renameModelPresetReferences'>; onModelReferencesRenamed?: (keys: readonly string[]) => void | Promise<void> };
/** Complete masked read composition; no unimplemented settings operation is advertised. */
export class GatewaySettings {
  readonly #oauth?: GatewayProviderOAuth;
  readonly #mcpRuntime?: GatewayMcpRuntime;
  readonly #agentPlugins?: GatewayAgentPlugins;
  readonly #cliRuntime?: GatewayCliAppsRuntime;
  readonly #channels?: GatewayChannelSettings;
  readonly #liveWebsocketAddress: boolean;
  readonly #channelState?: (name: string) => ChannelState | undefined;
  readonly dreamSupported: boolean;
  readonly #oauthMetadata?: GatewayOAuthMetadata; readonly #listenerHosts?: ReadonlySet<string>; readonly #releaseMetadata?: GatewayReleaseMetadata; readonly #installation?: GatewayInstallation; #websocketRunning: boolean | null = null; readonly #cliCatalog?: GatewayCliCatalog; readonly #scopedHttpTools: boolean; readonly #scopedExecTools: boolean; readonly #scopedFileTools: boolean; readonly #mcpEnvironment: Readonly<Record<string, string | undefined>>; readonly #authorizeCommand?: (path: string) => Promise<void>; readonly #authorizeRead?: (path: string) => Promise<void>; readonly #onPairingChanged?: () => void; readonly #usageLedger?: GatewayUsageLedger; readonly #liveTranscription: boolean; readonly #background: GatewayBackground;
  readonly #onRuntimeModelChanged?: (model: string, preset: string | null) => void; readonly #modelRuntime?: DevelopmentModelRuntime; readonly #modelReferences?: Pick<SessionState, 'renameModelPresetReferences'>; readonly #onModelReferencesRenamed?: (keys: readonly string[]) => void | Promise<void>; readonly #modelBinding?: DevelopmentModelBinding; readonly #liveModels: boolean; readonly #catalog: GatewayProviderModels; readonly #configuration: GatewayConfiguration; readonly #runtimeUpdates: boolean; readonly #providerUpdates: boolean; readonly #activeProviderKeys?: readonly string[]; readonly #workspaces?: GatewayWorkspaces; readonly #baseline: ConfigObject; readonly #version: string; readonly #commit: string | null;
  private constructor(configuration: GatewayConfiguration, baseline: ConfigObject, options: SettingsOptions) { this.#mcpRuntime = options.mcpRuntime; this.#cliRuntime = options.cliRuntime; this.#agentPlugins = options.agentPlugins; this.#channels = options.channelSettings; this.#liveWebsocketAddress = options.liveWebsocketAddress === true; this.#channelState = options.channelState; this.dreamSupported = options.dreamSupported === true; this.#oauth = options.oauth; this.#oauthMetadata = options.oauthMetadata ? new GatewayOAuthMetadata(options.oauthMetadata, path => configuration.authorizeStorage(path)) : undefined; this.#listenerHosts = options.listenerHosts ? new Set(options.listenerHosts) : undefined; this.#installation = options.installation === undefined ? undefined : gatewayInstallation(options.installation, options.version); if (options.releaseMetadata) { if (!this.#installation) throw new TypeError('release discovery requires the actual owning installation'); this.#releaseMetadata = new GatewayReleaseMetadata(configuration, this.#installation, options.releaseMetadata, (baseline.tools as ConfigObject).ssrfWhitelist as string[]); } this.#cliCatalog = options.cliCatalog ? new GatewayCliCatalog(configuration, { ...options.cliCatalog, installation: this.#installation }) : undefined; this.#scopedHttpTools = options.scopedHttpTools === true; this.#scopedExecTools = options.scopedExecTools === true; this.#scopedFileTools = options.scopedFileTools === true; this.#mcpEnvironment = Object.freeze({ ...configuration.environment, ...(options.mcpCommandPath !== undefined ? { PATH: options.mcpCommandPath } : {}) }); this.#authorizeCommand = options.authorizeCommand; this.#authorizeRead = options.authorizeRead; this.#onPairingChanged = options.onPairingChanged; this.#usageLedger = options.usageLedger; this.#liveTranscription = options.transcriptionUpdates === true; this.#configuration = configuration; this.#background = options.background ?? new GatewayBackground(configuration); this.#modelReferences = options.modelReferences; this.#onModelReferencesRenamed = options.onModelReferencesRenamed; this.#modelRuntime = options.developmentModelRuntime; this.#onRuntimeModelChanged = options.onRuntimeModelChanged; const binding = options.developmentModelRuntime?.binding ?? options.developmentModelBinding; this.#liveModels = binding !== undefined; this.#modelBinding = binding ? Object.freeze({ ...binding }) : undefined; this.#catalog = new GatewayProviderModels({ bindings: options.modelCatalogBindings, environment: configuration.environment, oauth: this.#oauth, providerProxy: options.providerProxy }); this.#runtimeUpdates = options.developmentRuntimeUpdates === true; this.#providerUpdates = options.developmentProviderUpdates === true; this.#activeProviderKeys = options.activeProviderKeys ? Object.freeze([...options.activeProviderKeys]) : undefined; this.#baseline = baseline; this.#workspaces = options.workspaces; this.#version = options.version; this.#commit = options.commit ?? null; }
  static async create(configuration: GatewayConfiguration, options: SettingsOptions): Promise<GatewaySettings> { if (options.developmentProviderUpdates && !options.activeProviderKeys) throw new TypeError('explicit active provider bindings are required'); if (options.developmentModelRuntime && options.developmentModelBinding && !isDeepStrictEqual(options.developmentModelRuntime.binding, options.developmentModelBinding)) throw new TypeError('model runtime binding does not match settings binding'); return new GatewaySettings(configuration, await configuration.run(config => activeSnapshot(config, options.activeProviderKeys, (options.developmentModelBinding ?? options.developmentModelRuntime) !== undefined, options.developmentModelRuntime !== undefined, options.transcriptionUpdates === true, options.channelSettings, options.liveWebsocketAddress, Boolean(options.mcpRuntime), Boolean(options.cliRuntime))), options); }
  #validateModel(config: Configuration, binding: DevelopmentModelBinding, options: { metadata?: ConfigObject; environment?: Readonly<Record<string, string | undefined>> }): void { if (this.#modelRuntime) this.#modelRuntime.snapshot(config, options); else developmentModelSnapshot(config, binding, options); }
  #modelNotification(before: Configuration, after: Configuration): (() => void) | undefined {
    const runtime = this.#modelRuntime, notify = this.#onRuntimeModelChanged; if (!runtime || !notify) return;
    const next = runtime.snapshot(after, { environment: this.#configuration.environment }); let previous: { modelName: string; modelPreset: string | null } | undefined;
    try { previous = runtime.snapshot(before, { environment: this.#configuration.environment }); } catch (error) { if (!(error instanceof GatewayReadError)) throw error; }
    if (previous?.modelName === next.modelName && previous.modelPreset === next.modelPreset) return;
    return () => { try { notify(next.modelName, next.modelPreset); } catch { console.warn('Could not notify runtime model change'); } };
  }
  runtimeModelName(): Promise<string | null> { const runtime = this.#modelRuntime; return runtime ? this.#configuration.run(config => runtime.snapshot(config, { environment: this.#configuration.environment }).modelName) : Promise.resolve(null); }
  usage(query: URLSearchParams, signal?: AbortSignal): Promise<ConfigObject> {
    const details = query.get('details'); if (details !== null && details !== 'true' && details !== 'false') return Promise.reject(new GatewayReadError(400, 'details must be true or false'));
    const ledger = this.#usageLedger; if (!ledger) return Promise.reject(new GatewayReadError(503, 'usage owner unavailable'));
    return this.#configuration.run(config => config.data.agents.defaults.timezone).then(timezone => ledger.payload(timezone, details === 'true', signal));
  }
  read(): Promise<ConfigObject> { return this.#configuration.run(config => this.project(config)); }
  modelApi(query: URLSearchParams): Promise<ConfigObject> { return this.#configuration.run(config => settingsModelApi(config, query, this.#configuration.environment, this.#oauth?.copilotModelApi.bind(this.#oauth))); }
  providerModels(query: URLSearchParams, signal?: AbortSignal): Promise<ConfigObject> { query = new URLSearchParams(query); return this.#configuration.run(async config => ({ config, oauthStatus: settingsProviderSpec(stripPythonWhitespace(query.get('provider') ?? ''))?.is_oauth ? await this.#oauthStatus(config) : undefined })).then(({ config, oauthStatus }) => this.#catalog.read(config, query, signal, oauthStatus)); }
  #oauthStatus(config: Configuration) { return this.#oauth?.snapshot() ?? this.#oauthMetadata?.snapshot(config); }
  get oauthSupported(): boolean { return this.#oauth?.enabled === true; }
  async providerOAuth(action: 'login' | 'complete' | 'logout', payload: ConfigObject, localBrowser: boolean): Promise<ConfigObject> {
    const oauth = this.#oauth;
    if (!oauth?.enabled) throw new GatewayReadError(501, 'Provider sign-in is unavailable in this profile.');
    const provider = typeof payload.provider === 'string' ? payload.provider.trim().replaceAll('-', '_') : null;
    if (!isOAuthName(provider) || !oauth.has(provider)) throw new GatewayReadError(400, 'Unknown OAuth provider.');
    const fields = action === 'login' ? ['provider', 'remote_browser'] : action === 'complete' ? ['provider', 'flow_id', 'authorization_response', 'cancel'] : ['provider'];
    if (Object.keys(payload).some(key => !fields.includes(key))) throw new GatewayReadError(400, 'Invalid provider sign-in fields.');
    if (action === 'login') {
      if (payload.remote_browser !== undefined && typeof payload.remote_browser !== 'boolean') throw new GatewayReadError(400, 'remote_browser must be a boolean.');
      const proxy = await this.#configuration.run(config => {
        const resolved = resolveConfigEnvVars(config, { ...this.#configuration.environment });
        return settingsProviderConnection(resolved, provider)?.useProxy ? oauth.approvedProxy(provider, resolved.data.network.proxy) : undefined;
      });
      return oauth.start(provider, !localBrowser || payload.remote_browser === true, proxy);
    }
    if (action === 'logout') { await oauth.logout(provider); return this.read(); }
    const id = payload.flow_id, response = payload.authorization_response;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{43}$/u.test(id)) throw new GatewayReadError(400, 'flow_id is required.');
    if (response !== undefined && (typeof response !== 'string' || response.length > 8192)) throw new GatewayReadError(400, 'Invalid provider authorization response.');
    if (payload.cancel !== undefined && typeof payload.cancel !== 'boolean') throw new GatewayReadError(400, 'cancel must be a boolean.');
    if (payload.cancel) {
      await oauth.cancel(provider, id);
      return { status: 'cancelled', provider, flow_id: id };
    }
    return await oauth.complete(provider, id, response) ? this.read() : { status: 'pending', provider, flow_id: id };
  }
  updateRuntime(payload: ConfigObject, authority: { localBrowser?: boolean } = {}): Promise<ConfigObject> {
    if (!this.#runtimeUpdates) return Promise.reject(new GatewayReadError(501, 'runtime settings mutation is not enabled'));
    if (Object.keys(payload).some(key => key !== 'values') || !object(payload.values)) return Promise.reject(new GatewayReadError(400, 'values must be an object'));
    const capability = mutationExecutionCapability('settings.runtime_config.update', payload); if (capability && !(this.dreamSupported && capability === 'webui.dream.v1' || this.cliSupported && capability === CLI_EXECUTION_CAPABILITY)) return Promise.reject(new GatewayReadError(501, `unsupported capability: ${capability}`));
    const dreamSupported = this.dreamSupported, cliSupported = this.cliSupported, listenerHosts = this.#listenerHosts, scopedFileTools = this.#scopedFileTools, scopedExecTools = this.#scopedExecTools, scopedHttpTools = this.#scopedHttpTools;
    const result = new GatewayRuntimeSettings(this.#configuration).updateAndProject(payload.values, { localBrowser: authority.localBrowser === true, validateChange(before, after) {
      if (listenerHosts && !listenerHosts.has(String(after['gateway.host']))) throw new GatewayReadError(403, 'operator listener is outside the explicitly approved host scope');
      for (const [field, value] of Object.entries(after)) if (!developmentRuntimeFields.has(field) && !(dreamSupported && field === 'agents.defaults.dream.enabled') && !(runtimeActivationCapability(field) && value === false) && !(cliSupported && field === 'tools.cli_apps.enable') && !(scopedFileTools && field === 'tools.file.enable') && !(scopedExecTools && field === 'tools.exec.enable') && !(scopedHttpTools && field === 'tools.web.enable') && !(listenerHosts && ['gateway.host', 'gateway.port'].includes(field)) && !isDeepStrictEqual(value, before[field])) throw new GatewayReadError(501, `development runtime change is not implemented: ${field}`);
    } }, config => { if (scopedHttpTools && config.data.tools.web.enable && (config.data.tools.web.fetch.useJinaReader || config.data.tools.web.useProxy)) throw new GatewayReadError(501, 'unsupported capability: webui.network-routing.execution.v1'); this.#modelRuntime?.snapshot(config, { environment: this.#configuration.environment }); return this.project(config); });
    if (cliSupported && Object.hasOwn(payload.values, 'tools.cli_apps.enable')) return result.then(async projected => {
      await this.#configuration.run(config => this.#cliRuntime!.refresh(config));
      return projected;
    });
    return result;
  }
  updateService(service: 'search' | 'image', payload: ConfigObject): Promise<ConfigObject> {
    return this.#configuration.run(async current => { const change = updateServiceSettings(current, service, payload); if (service === 'image' && change.next.data.tools.imageGeneration.enabled) throw new GatewayReadError(501, 'unsupported capability: webui.image-generation.execution.v1'); if (service === 'search' && this.#scopedHttpTools && change.next.data.tools.web.enable && (change.next.data.tools.web.fetch.useJinaReader || change.next.data.tools.web.useProxy)) throw new GatewayReadError(501, 'unsupported capability: webui.network-routing.execution.v1'); const result = await this.project(change.next); if (change.changed) await saveConfig(change.next); return result; });
  }
  updateNetworkSafety(payload: ConfigObject): Promise<ConfigObject> {
    if (!this.#workspaces) return Promise.reject(new GatewayReadError(503, 'workspace owner unavailable'));
    return this.#configuration.run(async current => { const change = updateNetworkSafetySettings(current, payload); if (change.changed) await saveConfig(change.next); if (change.defaultAccessMode !== undefined) await this.#workspaces!.setDefaultAccessMode(change.defaultAccessMode); return this.project(change.next); });
  }
  updateTranscription(payload: ConfigObject): Promise<ConfigObject> {
    if (!this.#liveTranscription) return Promise.reject(new GatewayReadError(501, 'transcription settings owner unavailable'));
    return this.#configuration.run(async current => { const change = updateTranscriptionSettings(current, payload), result = await this.project(change.next); if (change.changed) await saveConfig(change.next); return result; });
  }
  updateAgent(payload: ConfigObject): Promise<ConfigObject> {
    const binding = this.#modelBinding; if (!binding) return Promise.reject(new GatewayReadError(501, 'agent settings mutation requires an applied development binding'));
    return this.#configuration.run(async current => { const change = updateSettingsAgent(current, payload, { oauthStatus: await this.#oauthStatus(current) }); this.#validateModel(change.next, binding, { environment: this.#configuration.environment }); const notify = this.#modelNotification(current, change.next), result = await this.project(change.next); if (change.changed) { await saveConfig(change.next); notify?.(); } return result; });
  }
  updateModelOrder(payload: ConfigObject): Promise<ConfigObject> {
    if (!this.#modelRuntime) return Promise.reject(new GatewayReadError(501, 'model call order mutation requires an applied chain runtime'));
    return this.#configuration.run(async current => { const change = updateSettingsModelOrder(current, payload); this.#modelRuntime!.snapshot(change.next, { environment: this.#configuration.environment }); const notify = this.#modelNotification(current, change.next), result = await this.project(change.next); if (change.changed) { await saveConfig(change.next); notify?.(); } return result; });
  }
  deleteModel(payload: ConfigObject): Promise<ConfigObject> {
    const binding = this.#modelBinding; if (!binding) return Promise.reject(new GatewayReadError(501, 'model settings mutation requires an applied development binding'));
    return this.#configuration.run(async current => { const next = deleteSettingsModel(current, payload); this.#validateModel(next, binding, { environment: this.#configuration.environment }); const notify = this.#modelNotification(current, next), result = await this.project(next); await saveConfig(next); notify?.(); return result; });
  }
  createModel(payload: ConfigObject): Promise<ConfigObject> {
    const binding = this.#modelBinding; if (!binding) return Promise.reject(new GatewayReadError(501, 'model settings mutation requires an applied development binding'));
    return this.#configuration.run(async current => { const change = createSettingsModel(current, payload, { oauthStatus: await this.#oauthStatus(current) }); this.#validateModel(change.next, binding, { environment: this.#configuration.environment }); const notify = this.#modelNotification(current, change.next), result = await this.project(change.next); await saveConfig(change.next); notify?.(); return { ...result, created_model_preset: change.name }; });
  }
  updateModel(payload: ConfigObject): Promise<ConfigObject> {
    const binding = this.#modelBinding; if (!binding) return Promise.reject(new GatewayReadError(501, 'model settings mutation requires an applied development binding'));
    return this.#configuration.run(async current => {
      const change = updateSettingsModel(current, payload, { oauthStatus: await this.#oauthStatus(current) }), references = this.#modelReferences; if (change.renamed && !references) throw new GatewayReadError(501, 'cross-session model preset renaming is not implemented');
      this.#validateModel(change.next, binding, { environment: this.#configuration.environment }); const notify = this.#modelNotification(current, change.next), result = await this.project(change.next);
      const keys = change.renamed ? await references!.renameModelPresetReferences(change.renamed.oldName, change.renamed.newName) : [];
      try { if (change.changed) await saveConfig(change.next); } catch (error) { if (change.renamed && keys.length) { try { await references!.renameModelPresetReferences(change.renamed.newName, change.renamed.oldName, { onlyKeys: keys }); } catch (rollback) { throw new AggregateError([error, rollback], 'Could not save model preset rename'); } } throw error; }
      if (change.renamed) { try { await this.#onModelReferencesRenamed?.(keys); } catch { console.warn('Could not notify model preset rename'); } }
      if (change.changed) notify?.();
      return result;
    });
  }
  updateBackground(owner: object | undefined, payload: ConfigObject): Promise<ConfigObject> { if (!owner) return Promise.reject(new GatewayReadError(403, 'access_denied')); return this.#background.update(owner, payload); }
  deleteBackground(payload: ConfigObject): Promise<ConfigObject> { return this.#background.delete(payload); }
  updateBackgroundStyle(payload: ConfigObject): Promise<ConfigObject> { return this.#configuration.run(config => saveSettingsBackgroundStyle(config, payload)); }
  backgroundStyle(): Promise<ConfigObject> { return this.#configuration.run(settingsBackgroundStyle); }
  background(signal?: AbortSignal): Promise<Buffer> { return this.#background.read(signal).then(result => result.data); }
  updatePairing(action: 'approve' | 'deny', payload: ConfigObject): Promise<ConfigObject> { return this.#configuration.run(async config => { const result = await mutateSettingsPairing(config, action, payload, Date.now() / 1000, path => this.#configuration.authorizeStorage(path)); try { this.#onPairingChanged?.(); } catch { console.warn('Could not notify pairing change'); } return result; }); }
  pairing(): Promise<ConfigObject> { return this.#configuration.run(config => settingsPairing(config, Date.now() / 1000, path => this.#configuration.authorizeStorage(path))); }
  versionCheck(query: URLSearchParams, signal?: AbortSignal): Promise<ConfigObject> { if (!this.#releaseMetadata) throw new GatewayReadError(501, 'owning release metadata is not composed'); return this.#releaseMetadata.check(query, signal); }
  setWebsocketRunning(running: boolean): void { this.#websocketRunning = running; }
  get channelsSupported(): boolean { return Boolean(this.#channels); }
  supportsChannel(name: unknown): boolean { return typeof name === 'string' && this.#channels?.has(name) === true; }
  async channelAction(operation: 'enable' | 'disable' | 'configure' | 'validate', payload: ConfigObject): Promise<ConfigObject> {
    if (!this.#channels) throw new GatewayReadError(501, 'Channel management is unavailable');
    const result = await this.#channels.action(operation, payload);
    if (operation === 'validate') return result;
    const features = await this.features();
    return operation === 'configure' ? { ...result, nanobot_features: features } : features;
  }
  async channelConnect(operation: string, payload: ConfigObject): Promise<ConfigObject> {
    if (!this.#channels) throw new GatewayReadError(501, 'Channel management is unavailable');
    const result = await this.#channels.connect(operation, payload);
    if (result.status === 'succeeded') result.nanobot_features = await this.features();
    return result;
  }
  features(): Promise<ConfigObject> {
    if (!this.#installation) throw new GatewayReadError(501, 'owning installation metadata is not composed');
    return this.#configuration.run(async config => {
      const payload = await settingsFeatures(config, this.#installation!, { storage: path => this.#configuration.authorizeStorage(path) });
      if (this.#channels && Array.isArray(payload.features)) for (const entry of payload.features) if (object(entry) && entry.type === 'channel') {
        entry.runtime_managed = this.#channels.has(entry.name);
        if (entry.runtime_managed === true) {
          const connect = this.#channels.connectAllowed(entry.name);
          if (connect !== undefined) entry.runtime_connect = connect;
        }
      }
      return this.#websocketRunning === null ? payload : overlayFeatureRuntime(payload, this.#websocketRunning, this.#channelState);
    });
  }
  get cliSupported(): boolean { return Boolean(this.#cliRuntime); }
  cliApps(query: URLSearchParams): Promise<ConfigObject> {
    const cli = this.#cliRuntime;
    if (cli) return this.#configuration.run(config => cli.read(config, query));
    if (this.#cliCatalog) return this.#cliCatalog.read(query);
    query = new URLSearchParams(query);
    return this.#configuration.run(config => settingsCliApps(config, query, this.#configuration.environment, { installation: this.#installation }));
  }
  cliAction(operation: 'install' | 'update' | 'uninstall' | 'test', payload: ConfigObject): Promise<ConfigObject> {
    const cli = this.#cliRuntime;
    if (!cli || typeof payload.name !== 'string') throw new GatewayReadError(403, 'CLI app is outside the selected profile grant');
    const name = payload.name.trim();
    return this.#configuration.run(async config => {
      const last = await cli.action(config, operation, name);
      return { ...await cli.read(config, new URLSearchParams()), last_action: last };
    });
  }
  get pluginsSupported(): boolean { return Boolean(this.#agentPlugins); }
  pluginAction(payload: ConfigObject, enable: boolean): Promise<ConfigObject> {
    const plugins = this.#agentPlugins;
    if (!plugins || typeof payload.name !== 'string') throw new GatewayReadError(403, 'Agent Plugin is outside the selected profile grant');
    const name = payload.name.trim();
    return this.#configuration.run(async config => {
      const last = await plugins.setEnabled(config, name, enable);
      const projected = await settingsMcpPresets(config, this.#mcpEnvironment, this.#mcpAuthority());
      return { ...(this.#mcpRuntime?.project(projected) ?? projected), last_action: last, requires_restart: false };
    });
  }
  #mcpRedirect = '';
  setMcpOAuthCallback(url: string): void { this.#mcpRedirect = url; }

  get mcpOAuthSupported(): boolean { return Boolean(this.#mcpRuntime?.oauth); }

  mcpOAuthStatus(id: unknown): ConfigObject {
    const oauth = this.#mcpRuntime?.oauth;
    if (!oauth) throw new GatewayReadError(501, 'MCP OAuth is outside the selected profile grant');
    return oauth.status(id);
  }

  mcpOAuthAction(operation: 'start' | 'complete' | 'cancel', payload: ConfigObject): Promise<ConfigObject> {
    const mcp = this.#mcpRuntime, oauth = mcp?.oauth;
    if (!mcp || !oauth || !this.#mcpRedirect) throw new GatewayReadError(501, 'MCP OAuth is outside the selected profile grant');
    if (operation === 'cancel') return Promise.resolve(oauth.cancel(payload.flow_id));
    if (operation === 'complete') return this.mcpOAuthComplete(payload.callback_url, payload.flow_id ?? null);
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!mcp.oauthAllowed(name)) throw new GatewayReadError(403, 'MCP OAuth is outside the selected profile grant');
    return this.#configuration.run(async config => {
      const configured = Object.hasOwn(config.data.tools.mcpServers, name);
      if (!configured || payload.use_proxy !== undefined) {
        await updateMcpConfiguration(config, configured ? 'proxy' : 'enable', payload, this.#mcpEnvironment, this.#mcpAuthority(), mcp);
      }
    }).then(() => this.#configuration.run(async config => {
      const server = Object.hasOwn(config.data.tools.mcpServers, name) ? config.data.tools.mcpServers[name] : undefined;
      if (!server) throw new GatewayReadError(404, 'MCP server is not configured');
      if (payload.reset === true || payload.reset === 'true') await mcp.resetOAuth(name);
      return mcp.startOAuth(name, server, this.#mcpRedirect);
    }));
  }

  mcpOAuthComplete(callback: unknown, id?: unknown): Promise<ConfigObject> {
    const mcp = this.#mcpRuntime, oauth = mcp?.oauth;
    if (!mcp || !oauth) throw new GatewayReadError(501, 'MCP OAuth is outside the selected profile grant');
    return this.#configuration.run(config => oauth.complete(id, callback, (name, url) => {
      const servers = config.data.tools.mcpServers;
      const server = Object.hasOwn(servers, name) ? servers[name] : undefined;
      if (!server?.auth || server.url !== url) throw new GatewayReadError(409, 'MCP configuration changed during authorization');
      return () => mcp.activateOAuth(name, servers);
    }));
  }

  get mcpSupported(): boolean { return Boolean(this.#mcpRuntime); }
  #mcpAuthority() { return { command: this.#authorizeCommand, read: this.#authorizeRead, storage: (path: string) => this.#configuration.authorizeStorage(path) }; }
  updateMcp(action: McpConfigurationAction, payload: ConfigObject): Promise<ConfigObject> {
    return this.#configuration.run(config => updateMcpConfiguration(config, action, payload, this.#mcpEnvironment, this.#mcpAuthority(), this.#mcpRuntime));
  }
  mcpAction(operation: 'test' | 'reconnect', payload: ConfigObject): Promise<ConfigObject> {
    const mcp = this.#mcpRuntime, name = typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!mcp || !mcp.hasGrant(name)) throw new GatewayReadError(403, 'MCP server is outside the selected profile grant');
    return this.#configuration.run(async config => {
      const servers = config.data.tools.mcpServers, server = Object.hasOwn(servers, name) ? servers[name] : undefined;
      if (!server) throw new GatewayReadError(404, 'MCP server is not configured');
      mcp.validate(name, server);
      const last = operation === 'test' ? await mcp.test(name, server) : { ok: true, message: 'Retrying the MCP connection.' };
      if (operation === 'reconnect') await mcp.apply(servers, name);
      return { ...mcp.project(await settingsMcpPresets(config, this.#mcpEnvironment, this.#mcpAuthority())), last_action: last, requires_restart: false };
    });
  }
  mcpPresets(): Promise<ConfigObject> {
    return this.#configuration.run(async config => {
      await this.#agentPlugins?.refresh(config);
      const payload = await settingsMcpPresets(config, this.#mcpEnvironment, this.#mcpAuthority());
      return this.#mcpRuntime?.project(payload) ?? payload;
    });
  }
  migrateModels(payload: ConfigObject): Promise<ConfigObject> {
    const binding = this.#modelBinding; if (!binding) return Promise.reject(new GatewayReadError(501, 'model settings mutation requires an applied development binding'));
    if (Object.keys(payload).length) return Promise.reject(new GatewayReadError(400, 'model migration accepts no options'));
    return this.#configuration.run(async current => { const change = migrateSettingsModels(current); this.#validateModel(change.next, binding, { environment: this.#configuration.environment }); const notify = this.#modelNotification(current, change.next), result = await this.project(change.next); if (change.changed) { await saveConfig(change.next); notify?.(); } return result; });
  }
  updateProvider(action: 'create' | 'update', payload: ConfigObject): Promise<ConfigObject> {
    if (!this.#providerUpdates) return Promise.reject(new GatewayReadError(501, 'provider settings mutation is not enabled'));
    return this.#configuration.run(async current => { const change = applySettingsProvider(current, action, payload, { environment: this.#configuration.environment, immutableProviders: this.#modelRuntime ? [] : [...new Set(this.#activeProviderKeys ?? [])], allowActiveLabels: this.#modelRuntime !== undefined }); this.#modelRuntime?.snapshot(change.next, { environment: this.#configuration.environment }); const result = await this.project(change.next); if (change.createdProvider) result.created_provider = change.createdProvider; if (change.changed) await saveConfig(change.next); return result; });
  }
  /** Also usable by a serialized mutation while it owns this same config snapshot. */
  async project(config: Configuration): Promise<ConfigObject> {
    const workspaceState = await this.#workspaces?.payload(), current = activeSnapshot(config, this.#activeProviderKeys, this.#liveModels, this.#modelRuntime !== undefined, this.#liveTranscription, this.#channels, this.#liveWebsocketAddress, this.mcpSupported, this.cliSupported), baseline = structuredClone(this.#baseline); if (this.#modelRuntime) { delete current.providers; delete baseline.providers; } const pending = !isDeepStrictEqual(current, baseline), sections = pending ? ['runtime'] : [];
    const oauthStatus = await this.#oauthStatus(config);
    return { ...settingsModelsPayload(config, { oauthStatus }), ...settingsCapabilitiesPayload(config, { environment: this.#configuration.environment, oauthStatus }), ...await settingsSystemPayload(config, { version: this.#version, commit: this.#commit, defaultAccessMode: workspaceState?.default_access_mode === 'full' ? 'full' : 'default', environment: this.#configuration.environment }), requires_restart: pending, surface: 'browser', runtime_surface: 'browser', runtime_capabilities: { can_restart_engine: false, can_open_logs: false, can_export_diagnostics: false }, restart_behavior_by_section: { ...restartBehavior }, restart_required_sections: sections, apply_state: { status: pending ? 'pending' : 'idle', sections: [...sections] } };
  }
  async drain(): Promise<void> { await this.#releaseMetadata?.close(); await this.#cliCatalog?.close(); await this.#catalog.close(); await this.#background.close(); await this.#configuration.drain(); }
}
