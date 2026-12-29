import type { GatewaySubagentReads } from './subagent-reads.ts';
import type { GatewayLocalResources } from './local-resources.ts';
import { AUTOMATION_EXECUTION_CAPABILITY, CHANNEL_EXECUTION_CAPABILITY, CLI_EXECUTION_CAPABILITY, MCP_EXECUTION_CAPABILITY, PLUGIN_EXECUTION_CAPABILITY, mutationExecutionCapability } from '../../../client-events/message-capabilities.mts';
import type { GatewaySkillInstall } from './skill-install.ts';
import type { GatewayAutomations } from './automations.ts';
import { createHash } from 'node:crypto';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import type { RuntimeAdmission } from '../bus/admission.ts';
import { WorkspaceScopeError } from '../security/workspace.ts';
import type { GatewaySkills } from './skills.ts';
import type { GatewayWorkspaces } from './workspaces.ts';
import type { GatewaySidebarState } from './sidebar.ts';
import type { GatewaySettings } from './settings.ts';
import type { GatewayStarPrompt } from './star-prompt.ts';
import { settingsModelScalar } from './settings-model-update.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { RuntimeBusyError, RuntimeMaintenanceError } from '../bus/admission.ts';
import type { GatewayChat } from './chat.ts';
import { GatewayReadError } from './reads.ts';
type Operation = { digest: string; task: Promise<ConfigObject>; completed: number | null };
function canonical(value: Json): Json {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
/** Internal trusted-WebUI request owner; deliberately not wired to the incomplete listener. */
export class GatewayMutations {
  readonly #localResources?: GatewayLocalResources;
  readonly #skillInstall?: GatewaySkillInstall; readonly #automations?: GatewayAutomations; readonly #subagents?: GatewaySubagentReads;
  readonly #chat: GatewayChat; readonly #admission: RuntimeAdmission; readonly #sidebar?: GatewaySidebarState; readonly #workspaces?: GatewayWorkspaces; readonly #skills?: GatewaySkills; readonly #hasAutomations: (key: string) => Promise<boolean>;
  readonly #onSidebarUpdated?: (state: ConfigObject) => void;
  readonly #operations = new Map<string, Operation>();
  readonly #starPrompt?: GatewayStarPrompt; readonly #settings?: GatewaySettings;
  readonly #now: () => number;
  constructor(chat: GatewayChat, options: { localResources?: GatewayLocalResources; skillInstall?: GatewaySkillInstall; automations?: GatewayAutomations; subagents?: GatewaySubagentReads; onSidebarUpdated?: (state: ConfigObject) => void; admission: RuntimeAdmission; sidebar?: GatewaySidebarState; workspaces?: GatewayWorkspaces; skills?: GatewaySkills; starPrompt?: GatewayStarPrompt; settings?: GatewaySettings; hasAutomations: (key: string) => Promise<boolean>; now?: () => number }) { this.#localResources = options.localResources; this.#skillInstall = options.skillInstall; this.#automations = options.automations; this.#subagents = options.subagents; this.#onSidebarUpdated = options.onSidebarUpdated; this.#chat = chat; this.#admission = options.admission; this.#sidebar = options.sidebar; this.#workspaces = options.workspaces; this.#skills = options.skills; this.#starPrompt = options.starPrompt; this.#settings = options.settings; this.#hasAutomations = options.hasAutomations; this.#now = options.now ?? (() => performance.now() / 1000); }
  async request(trustedWebui: boolean, envelope: ConfigObject, authority: { localResources?: boolean; localBrowser?: boolean; peer?: object } = {}): Promise<ConfigObject> {
    const request = envelope.request_id;
    if (typeof request !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(request)) return { event: 'error', detail: 'invalid webui request_id' };
    const failure = (status: number, message: string): ConfigObject => ({ event: 'webui_response', request_id: request, ok: false, error: { status, message } });
    if (!trustedWebui) return failure(403, 'access_denied');
    const action = envelope.action, payload = envelope.payload;
    if (typeof action !== 'string' || !/^[a-z][a-z0-9_.]{0,127}$/.test(action)) return failure(400, 'invalid WebUI mutation action');
    if (!object(payload)) return failure(400, 'WebUI mutation payload must be an object');
    if (action.startsWith('remote.') && authority.localResources !== true) return failure(403, 'remote_connections_local_only');
    const encoded = JSON.stringify(canonical(payload)); if (Buffer.byteLength(encoded) > 1024 * 1024) return failure(413, 'WebUI mutation payload is too large');
    for (const [id, operation] of this.#operations) if (operation.completed !== null && this.#now() - operation.completed > 600) this.#operations.delete(id);
    const digest = createHash('sha256').update(action + '\0' + encoded).digest('hex');
    let operation = this.#operations.get(request);
    if (operation && operation.digest !== digest) return failure(409, 'request_id was already used for a different WebUI mutation');
    if (!operation) {
      if (this.#operations.size >= 1024) return failure(503, 'too many retained WebUI operations');
      const task = Promise.resolve().then(async (): Promise<ConfigObject> => {
        try {
          if (action.startsWith('remote.')) { if (authority.localResources !== true) throw new GatewayReadError(403, 'remote_connections_local_only'); if (!this.#localResources) throw new GatewayReadError(503, 'local_resource_unavailable'); return { event: 'webui_response', request_id: request, ok: true, result: await this.#localResources.call(action.slice('remote.'.length), payload) }; }
          const required = mutationExecutionCapability(action, payload);
          if (required === 'webui.provider-oauth.v1' && this.#settings?.oauthSupported) {
            const operation = action.slice('settings.provider.oauth_'.length) as 'login' | 'complete' | 'logout';
            const result = await this.#admission.withActivity(() => this.#settings!.providerOAuth(operation, payload, authority.localBrowser === true));
            return { event: 'webui_response', request_id: request, ok: true, result };
          }
          if (required === CHANNEL_EXECUTION_CAPABILITY && this.#settings?.channelsSupported ||
              (action === 'settings.feature.enable' || action === 'settings.feature.disable') && this.#settings?.supportsChannel(payload.name)) {
            const result = await this.#admission.withActivity(() => action.startsWith('settings.channel.connect.')
              ? this.#settings!.channelConnect(action.slice('settings.channel.connect.'.length), payload)
              : this.#settings!.channelAction(action.slice(action.lastIndexOf('.') + 1) as 'enable' | 'disable' | 'configure' | 'validate', payload));
            return { event: 'webui_response', request_id: request, ok: true, result };
          }
          if (required === CLI_EXECUTION_CAPABILITY && this.#settings?.cliSupported && action.startsWith('settings.cli_app.')) {
            const operation = action.slice('settings.cli_app.'.length) as 'install' | 'update' | 'uninstall' | 'test';
            const result = await this.#admission.withActivity(() => this.#settings!.cliAction(operation, payload));
            return { event: 'webui_response', request_id: request, ok: true, result };
          }
          if (required === PLUGIN_EXECUTION_CAPABILITY && this.#settings?.pluginsSupported) {
            const result = await this.#admission.withActivity(() => this.#settings!.pluginAction(payload, action.endsWith('.enable')));
            return { event: 'webui_response', request_id: request, ok: true, result };
          }
          if (required === MCP_EXECUTION_CAPABILITY && this.#settings?.mcpSupported && action.startsWith('settings.mcp.oauth_')) {
            const operation = action.slice('settings.mcp.oauth_'.length) as 'start' | 'complete' | 'cancel';
            const result = await this.#admission.withActivity(() => this.#settings!.mcpOAuthAction(operation, payload));
            return { event: 'webui_response', request_id: request, ok: true, result };
          }
          if (required === MCP_EXECUTION_CAPABILITY && this.#settings?.mcpSupported &&
              (action === 'settings.mcp.test' || action === 'settings.mcp.reconnect')) {
            const operation = action.slice('settings.mcp.'.length) as 'test' | 'reconnect';
            const result = await this.#admission.withActivity(() => this.#settings!.mcpAction(operation, payload));
            return { event: 'webui_response', request_id: request, ok: true, result };
          }
          if (required && !(required === 'webui.dream.v1' && this.#settings?.dreamSupported || required === AUTOMATION_EXECUTION_CAPABILITY && this.#automations?.cronSupported || required === CLI_EXECUTION_CAPABILITY && this.#settings?.cliSupported && action === 'settings.runtime_config.update')) throw new GatewayReadError(501, `unsupported capability: ${required}`);
          const rename = action === 'settings.model_configuration.update' && (Object.hasOwn(payload, 'new_name') || Object.hasOwn(payload, 'newName')) && stripPythonWhitespace(settingsModelScalar(payload.new_name ?? payload.newName, 'new_name')) !== stripPythonWhitespace(settingsModelScalar(payload.name ?? null, 'name'));
          if (rename) { if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable'); try { return await this.#admission.withPausedIfIdle(() => false, async () => ({ event: 'webui_response', request_id: request, ok: true, result: await this.#settings!.updateModel(payload) })); } catch (error) { if (error instanceof RuntimeBusyError) throw new GatewayReadError(409, error.message); throw error; } }
          return await this.#admission.withActivity(async () => {
          if (action === 'subagent.cancel') {
            if (!this.#subagents) throw new GatewayReadError(503, 'subagent manager unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#subagents.cancel(payload) };
          }
          if (action === 'subagent.resume_summary') {
            if (!this.#subagents) throw new GatewayReadError(501, 'subagent summary recovery is unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#subagents.resumeSummary(payload) };
          }
          if (action.startsWith('automation.')) { if (!this.#automations) throw new GatewayReadError(503, 'automation service unavailable'); return { event: 'webui_response', request_id: request, ok: true, result: await this.#automations.mutate(action.slice('automation.'.length), payload, request) }; }
          if (action === 'background.update' || action === 'background.delete') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: action === 'background.update' ? await this.#settings.updateBackground(authority.peer, payload) : await this.#settings.deleteBackground(payload) };
          }
          if (action === 'background.style') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.updateBackgroundStyle(payload) };
          }
          if (['settings.mcp.custom', 'settings.mcp.import', 'settings.mcp.import_cursor', 'settings.mcp.tools', 'settings.mcp.enable', 'settings.mcp.remove', 'settings.mcp.proxy'].includes(action)) {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.updateMcp(action === 'settings.mcp.import_cursor' ? 'import-cursor' : action.slice('settings.mcp.'.length) as import('./settings-mcp-update.ts').McpConfigurationAction, payload) };
          }
          if (action === 'settings.pairing.approve' || action === 'settings.pairing.deny') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.updatePairing(action.endsWith('.approve') ? 'approve' : 'deny', payload) };
          }
          if (action === 'settings.web_search.update' || action === 'settings.image_generation.update') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.updateService(action === 'settings.web_search.update' ? 'search' : 'image', payload) };
          }
          if (action === 'settings.network_safety.update') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.updateNetworkSafety(payload) };
          }
          if (action === 'settings.transcription.update') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.updateTranscription(payload) };
          }
          if (action === 'settings.agent.update') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.updateAgent(payload) };
          }
          if (action === 'settings.model_call_order.update') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.updateModelOrder(payload) };
          }
          if (action === 'settings.model_configuration.delete') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.deleteModel(payload) };
          }
          if (action === 'settings.model_configuration.create') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.createModel(payload) };
          }
          if (action === 'settings.model_configuration.update') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.updateModel(payload) };
          }
          if (action === 'settings.model_configuration.migrate') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.migrateModels(payload) };
          }
          if (action === 'settings.provider.create' || action === 'settings.provider.update') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.updateProvider(action === 'settings.provider.create' ? 'create' : 'update', payload) };
          }
          if (action === 'settings.runtime_config.update') {
            if (!this.#settings) throw new GatewayReadError(503, 'settings owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#settings.updateRuntime(payload, authority) };
          }
          if (action === 'star_prompt.claim' || action === 'star_prompt.dismiss') {
            if (!this.#starPrompt) throw new GatewayReadError(503, 'reminder owner unavailable');
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#starPrompt.mutate(action === 'star_prompt.claim' ? 'claim' : 'dismiss', payload) };
          }
          if (action === 'skill.install') { if (!this.#skillInstall) throw new GatewayReadError(503, 'skill installer unavailable'); return { event: 'webui_response', request_id: request, ok: true, result: await this.#skillInstall.install(payload, authority.localBrowser === true) }; }
          if (action === 'skill.update' || action === 'skill.delete') {
            if (!this.#skills) throw new GatewayReadError(503, 'skill owner unavailable');
            const result = action === 'skill.update' ? await this.#skills.update(payload) : await this.#skills.delete(payload, authority.localBrowser === true);
            return { event: 'webui_response', request_id: request, ok: true, result };
          }
          if (action === 'workspace.favorite' || action === 'workspace.resolve_project') {
            if (!this.#workspaces) throw new GatewayReadError(503, 'workspace owner unavailable');
            const result = action === 'workspace.favorite' ? await this.#workspaces.favorite(payload) : await this.#workspaces.resolveProject(payload);
            return { event: 'webui_response', request_id: request, ok: true, result };
          }
          if (action === 'sidebar.update') {
            return { event: 'webui_response', request_id: request, ok: true, result: await this.#writeSidebar(payload) };
          }
          if (action !== 'session.delete') throw new GatewayReadError(501, 'WebUI mutation is not implemented');
          if (Object.keys(payload).some(key => !['key', 'delete_automations'].includes(key)) || typeof payload.key !== 'string' || !payload.key.trim()) throw new GatewayReadError(400, 'invalid session delete request');
          if (payload.delete_automations !== undefined && typeof payload.delete_automations !== 'boolean') throw new GatewayReadError(400, 'invalid delete_automations');
          return { event: 'webui_response', request_id: request, ok: true, result: await this.#chat.deleteSession(payload.key, async () => {
            if (this.#automations) { const linked = await this.#automations.payload(String(payload.key), false); if (Array.isArray(linked.jobs) && linked.jobs.length) { if (!payload.delete_automations) return { deleted: false, blocked_by_automations: true, automations: linked.jobs }; await this.#automations.removeForSession(String(payload.key)); } } else if (await this.#hasAutomations(String(payload.key))) throw new GatewayReadError(501, 'automation-aware deletion is not implemented');
          }) };

          });
        } catch (error) { return failure(error instanceof GatewayReadError || error instanceof WorkspaceScopeError ? error.status : error instanceof RuntimeMaintenanceError ? 503 : 500, error instanceof GatewayReadError || error instanceof WorkspaceScopeError ? error.message : 'WebUI mutation failed'); }
      });
      operation = { digest, task, completed: null }; this.#operations.set(request, operation);
      const owned = operation; void task.then(() => { owned.completed = this.#now(); });
    }
    return structuredClone(await operation.task);
  }
  async #writeSidebar(payload: ConfigObject): Promise<ConfigObject> {
    if (!this.#sidebar) throw new GatewayReadError(503, 'sidebar owner unavailable');
    if (Object.keys(payload).some(key => key !== 'state') || !object(payload.state)) throw new GatewayReadError(400, 'state must be an object');
    const state = await this.#sidebar.write(payload.state); this.#onSidebarUpdated?.(state); return state;
  }
  setSidebarState(state: ConfigObject): Promise<ConfigObject> { return this.#admission.withActivity(() => this.#writeSidebar({ state })); }
  async drain(): Promise<void> { await Promise.all([...this.#operations.values()].map(operation => operation.task)); }
}
