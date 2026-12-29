import { GatewayChannelDelivery } from './channel-delivery.ts';
import { GatewayChannelSettings, projectChannelSettings } from './channel-settings.ts';
import { GatewayChannelCommands } from './channel-commands.ts';
import { GatewayChannels } from './channels.ts';
import { GatewayMcpRuntime } from './mcp-runtime.ts';
import { GatewayMcpOAuth } from './mcp-oauth.ts';
import { GatewayCliAppsRuntime } from './cli-apps-runtime.ts';
import { GatewayExtensionSandbox } from './extension-sandbox.ts';
import { GatewayAgentPlugins } from './agent-plugins.ts';
import { channelGrants } from './channel-access.ts';
import { providerProxyAddress } from '../provider/proxy.ts';
import { GatewayProviderOAuth } from './provider-oauth.ts';
import { oauthAccess } from './oauth-contract.ts';
import type { OAuthAccess } from './oauth-contract.ts';
import { GatewayPilotAdmission } from './pilot-admission.ts';
import { GatewayLocalResources } from './local-resources.ts';
import type { GatewayLocalResourcesOptions } from './local-resources.ts';
import type { GatewayLocalClientAssets } from './local-client-assets.ts';
import type { GatewayOAuthMetadataOptions } from './oauth-metadata.ts';
import { gatewayHealthIdentity, operatorListenerHosts, startGatewayHealthListener } from './health-listener.ts';
import { GatewaySkillsMarketplace } from './skills-marketplace.ts';
import { GatewaySkillInstall } from './skill-install.ts';
import { mcpCommandAvailable } from './settings-mcp-local.ts';
import { GatewayAutomations } from './automations.ts';
import { withCronTool } from './cron-tool.ts';
import { GatewaySubagents } from './subagents.ts';
import { GatewaySubagentReads } from './subagent-reads.ts';
import { withSubagentTool } from './subagent-tool.ts';
import { validateReleaseMetadataOptions } from './release-metadata.ts';
import type { GatewayReleaseMetadataOptions } from './release-metadata.ts';
import { gatewayInstallation } from './installation.ts';
import type { GatewayCliCatalogOptions } from './cli-catalog.ts';
import { createHttpTool } from '../tools/http.ts';
import { OutboundNetworkPolicy } from '../security/network.ts';
import { createGatewayScopedShell } from './scoped-shell.ts';
import { WorkspaceFiles } from '../execution/files.ts';
import { createFileTools } from '../tools/files.ts';
import { ToolRegistry } from '../tools/registry.ts';
import { GatewayPairingCommands } from './pairing-command.ts';
import { GatewayUsageLedger } from './usage-ledger.ts';
import { GatewayTranscription } from './transcription.ts';
import { GatewayPathAuthority } from './path-authority.ts';
import { GatewayLocalAttachments } from './local-attachments.ts';
import { GatewayDreamSchedule } from './dream-schedule.ts';
import { Dream } from '../agent/dream.ts';
import { sessionModelSelectionMetadata } from '../session/model-selection.ts';
import { MemoryJournal } from '../agent/memory-journal.ts';
import { OrdinaryMemoryArchiver } from '../agent/memory-archive.ts';
import { GatewaySessionCommands } from './session-commands.ts';
import { GatewayStatusCommands, estimateGatewayStatusPrompt } from './status-command.ts';
import { GatewayHelpCommands } from './help-command.ts';
import { GatewayBackground } from './background.ts';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import { AgentLoop } from '../agent/loop.ts';
import { ContextBuilder } from '../agent/context.ts';
import { MessageBus } from '../bus/index.ts';
import type { AgentRuntime } from '../agent/loop.ts';
import { OpenAIChatProvider } from '../provider/chat.ts';
import { openSessionStore } from '../session/open.ts';
import { canonicalStoragePath } from '../session/location.ts';
import { WorkspaceScopeResolver, currentWorkspaceScope } from '../security/workspace.ts';
import { GatewayAttachments } from './attachments.ts';
import { GatewayMedia } from './media.ts';
import { GatewaySidebarState } from './sidebar.ts';
import { GatewayWorkspaces } from './workspaces.ts';
import { GatewayFilePreviews } from './file-preview.ts';
import { developmentModelChainSnapshot } from './development-model.ts';
import { GatewayModelCommands } from './model-command.ts';
import { DevelopmentModelRuntime } from './development-model-runtime.ts';
import { GatewaySettings } from './settings.ts';
import { GatewayConfiguration } from './configuration.ts';
import { GatewaySkills } from './skills.ts';
import { GatewayChat } from './chat.ts';
import { GatewayReads } from './reads.ts';
import { GatewaySessionAccess } from './session-access.ts';
import { sessionMentionsRuntimeContext } from '../session/mentions.ts';
import { GatewayTemporaryChats } from './temporary.ts';
import { GatewayMutations } from './mutations.ts';
import { GatewayWebUI } from './webui.ts';
import { GatewayStarPrompt } from './star-prompt.ts';
import { startGatewayHttp } from './http.ts';
import type { GatewayHttp } from './http.ts';
import { validateGatewayIsolation, GatewayIsolationError } from './isolation.ts';
import type { GatewayRoots } from './isolation.ts';
export type DevelopmentGatewayOptions = { pilot?: GatewayPilotAdmission; channelFixture?: { grants: unknown; python: string; adapterBoundary?: boolean }; localResources?: Omit<GatewayLocalResourcesOptions, 'directory'>; localAssets?: GatewayLocalClientAssets; oauthMetadata?: GatewayOAuthMetadataOptions; oauthFixtures?: readonly OAuthAccess[]; dreamFixture?: boolean; cronFixture?: boolean; localTriggerFixture?: boolean; subagentFixture?: boolean; providerProxyFixture?: string; operatorListener?: { identity: unknown }; responses?: boolean; registeredProviders?: boolean; marketplace?: { testOrigin?: string; allowedOrigins?: readonly string[] }; releaseMetadata?: GatewayReleaseMetadataOptions; installation?: unknown; cliCatalog?: GatewayCliCatalogOptions; enabled: boolean; protectedStartup?: boolean; scopedFileTools?: boolean; scopedExecTools?: boolean; scopedHttpTools?: boolean; source: GatewayRoots; target: GatewayRoots; secret: string; version: string; providerBase: string; model: string; apiKey?: string; additionalProjectRoots?: readonly string[]; additionalProviders?: readonly { providerBase: string; apiKey?: string }[]; port?: number };
/** Shared isolated composition; only a verified installed admission enables public pilot authority. */
export async function startIsolatedDevelopmentGateway(options: DevelopmentGatewayOptions): Promise<{ gateway: GatewayHttp; roots: GatewayRoots; operatorUrl?: string; activate(): Promise<void>; maintenance(): () => void; internal: { webui: GatewayWebUI; attachments: GatewayAttachments; background: GatewayBackground; dream?: Dream; subagents?: GatewaySubagents; maximumMessageBytes: number }; close(): Promise<void> }> {
  if (options.pilot !== undefined && (!(options.pilot instanceof GatewayPilotAdmission) || options.source !== options.pilot.source || options.target !== options.pilot.target || options.localAssets !== options.pilot.assets)) throw new GatewayIsolationError('installed pilot admission identity mismatch');
  if (options.scopedHttpTools !== undefined && typeof options.scopedHttpTools !== 'boolean') throw new GatewayIsolationError('scoped HTTP tools require explicit boolean selection');
  if (options.scopedExecTools !== undefined && typeof options.scopedExecTools !== 'boolean') throw new GatewayIsolationError('scoped shell tools require explicit boolean selection');
  if (options.scopedFileTools !== undefined && typeof options.scopedFileTools !== 'boolean') throw new GatewayIsolationError('scoped file tools require explicit boolean selection');
  if (options.protectedStartup && !options.pilot?.packaged) throw new GatewayIsolationError('protected startup requires a verified wheel');
  if (options.enabled !== true) throw new GatewayIsolationError('TypeScript development runtime requires explicit opt-in');
  if (!options.secret?.trim() || !options.version || options.version.length > 80 || /[^\x20-\x7e]/.test(options.version) || !options.model?.trim() || options.model.length > 200 || /[^\x20-\x7e]/.test(options.model)) throw new TypeError('explicit development authentication/version/model is required');
  if (options.port !== undefined && (!Number.isSafeInteger(options.port) || options.port < 0 || options.port > 65535)) throw new RangeError('invalid development listener port');
  const healthIdentity = options.operatorListener ? gatewayHealthIdentity(options.operatorListener.identity, options.version) : undefined;
  const installation = options.installation === undefined ? undefined : gatewayInstallation(options.installation, options.version);
  if (options.releaseMetadata) { if (!installation) throw new GatewayIsolationError('release discovery requires the actual owning installation'); validateReleaseMetadataOptions(options.releaseMetadata); }
  const validateEndpoint = (value: string) => { const endpoint = new URL(value); if ((options.pilot ? !options.pilot.services.providers.some(binding => binding.providerBase === value) : endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname)) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new GatewayIsolationError('development provider must be an explicit HTTP loopback fixture'); return endpoint; };
  if ((options.additionalProviders?.length ?? 0) > 31) throw new GatewayIsolationError('development transport registry exceeds thirty-two fixtures');
  const endpoint = validateEndpoint(options.providerBase), additionalBindings = options.additionalProviders?.map(value => ({ providerBase: validateEndpoint(value.providerBase).href.replace(/\/$/, ''), apiKey: value.apiKey ?? '' }));
  const bindings = [{ providerBase: endpoint.href.replace(/\/$/, ''), apiKey: options.apiKey ?? '' }, ...additionalBindings ?? []]; if (new Set(bindings.map(value => JSON.stringify(value))).size !== bindings.length) throw new GatewayIsolationError('duplicate development transport binding');
  const isolation = await validateGatewayIsolation(options.source, options.target, { packaged: options.pilot?.packaged === true }), roots = isolation.target, configPath = join(roots.configRoot, 'config.json'), paths = await GatewayPathAuthority.create(isolation, options.additionalProjectRoots), authorizeRead = (path: string) => paths.read(path);
  let existing = false; try { await lstat(configPath); existing = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const configOptions = { home: roots.configRoot, userHome: roots.configRoot, env: {}, timezone: 'UTC' }, config = await loadConfig(configPath, configOptions);
  if (existing && await canonicalStoragePath(config.workspacePath) !== roots.workspaceRoot) throw new GatewayIsolationError('development config workspace does not match isolated target');
  for (const path of new Set(Object.values(roots))) { await mkdir(path, { recursive: true, mode: 0o700 }); await chmod(path, 0o700); }
  await validateGatewayIsolation(isolation.source, roots, { packaged: isolation.packaged === true });
  await paths.activate();
  const subagentsAllowed = options.pilot?.services.subagents === true || !options.pilot && options.subagentFixture === true;
  const localTriggersAllowed = options.pilot?.services.triggers === true || !options.pilot && options.localTriggerFixture === true;
  const cronAllowed = options.pilot?.services.cron === true || !options.pilot && options.cronFixture === true;
  const dreamAllowed = process.platform === 'linux' && (options.pilot?.services.dream === true || !options.pilot && options.dreamFixture === true);
  config.data.agents.defaults.workspace = roots.workspaceRoot; if (!existing) { config.data.agents.defaults.provider = 'openai'; config.data.agents.defaults.model = options.model; config.data.agents.defaults.modelPreset = null; config.data.agents.defaults.fallbackModels = []; } if (!dreamAllowed || !existing) config.data.agents.defaults.dream.enabled = false; config.data.agents.defaults.langfuseEnabled = false;
  if (!healthIdentity) config.data.gateway.host = '127.0.0.1'; else if (!operatorListenerHosts.includes(config.data.gateway.host)) throw new GatewayIsolationError('operator listener host is outside the explicitly approved loopback scope'); config.data.gateway.heartbeat.enabled = false;
  config.data.tools.webuiAllowRemotePackageInstall = false; if (!existing) config.data.tools.restrictToWorkspace = true; if (!options.scopedExecTools) config.data.tools.exec.enable = false; else if (!existing) { config.data.tools.exec.enable = true; config.data.tools.exec.sandbox = 'bwrap'; } if (!options.scopedFileTools) config.data.tools.file.enable = false; else if (!existing) config.data.tools.file.enable = true; config.data.tools.my.enable = false; if (process.platform !== 'linux' || !Object.keys(options.pilot?.services.cliApps ?? {}).length) config.data.tools.cliApps.enable = false; if (!options.scopedHttpTools) config.data.tools.web.enable = false; else if (!existing) { config.data.tools.web.enable = true; config.data.tools.web.fetch.useJinaReader = false; } if (!existing) config.data.tools.imageGeneration.enabled = false; if (!existing) config.data.tools.mcpServers = {}; if (!existing) config.data.transcription.enabled = false;
  const mcpAccess = options.pilot?.services.mcp, cliGrants = options.pilot?.services.cliApps;
  const pluginGrants = options.pilot?.services.agentPlugins ?? [];
  const extensionSandbox = new GatewayExtensionSandbox(roots, paths);
  const mcpOAuthGrants = options.pilot?.services.mcpOAuth ?? {};
  const mcpOAuth = Object.keys(mcpOAuthGrants).length ? new GatewayMcpOAuth(config.runtimeDataDir, path => paths.storage(path)) : undefined;
  const mcpRuntime = pluginGrants.length || mcpAccess && Object.keys(mcpAccess).length ? new GatewayMcpRuntime(mcpAccess ?? {}, extensionSandbox, options.pilot?.services.mcpProxy, mcpOAuth, mcpOAuthGrants) : undefined;
  const agentPlugins = pluginGrants.length ? new GatewayAgentPlugins(pluginGrants, { read: authorizeRead, storage: path => paths.storage(path) }, mcpRuntime!) : undefined;
  const channelAccess = options.pilot?.services.channels ?? channelGrants(options.channelFixture?.grants, true, options.channelFixture?.adapterBoundary === true);
  const channelConnect = options.pilot?.services.channelConnect ?? [];
  const channelDeliveryAllowed = options.pilot?.services.channelDelivery === true;
  const channelConfig = projectChannelSettings(channelAccess, config.data.channels, channelConnect);
  for (const [name, value] of Object.entries(config.data.channels)) if (object(value) && typeof value.enabled === 'boolean') value.enabled = !!options.pilot && name === 'websocket';
  for (const [name, value] of Object.entries(channelConfig)) config.data.channels[name] = structuredClone(value);
  if (!existing) { config.data.providers.openai.apiBase = endpoint.href.replace(/\/$/, ''); config.data.providers.openai.apiKey = options.apiKey ?? ''; }
  const websocket = config.data.channels.websocket, limit = object(websocket) ? websocket.maxMessageBytes ?? websocket.max_message_bytes : undefined;
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1024 || limit > 41943040)) throw new GatewayIsolationError('invalid WebSocket message limit');
  const maximumMessageBytes = typeof limit === 'number' ? limit : 37748736;
  const oauthProviders = options.pilot?.services.oauthProviders ?? oauthAccess(options.oauthFixtures, true);
  const providerProxy = options.pilot?.services.providerProxy ?? providerProxyAddress(options.providerProxyFixture, true);
  const oauth = oauthProviders.length ? new GatewayProviderOAuth(roots.configRoot, oauthProviders, path => paths.storage(path), providerProxy) : undefined;
  const configuration = new GatewayConfiguration(configPath, configOptions, path => paths.storage(path)), modelBinding = Object.freeze({ providerBase: endpoint.href.replace(/\/$/, ''), apiKey: options.apiKey ?? '', responses: Boolean(options.pilot) || options.responses === true, registered: Boolean(options.pilot) || options.registeredProviders === true, oauthProviders, providerProxy, ...(additionalBindings ? { additionalBindings } : {}) }); developmentModelChainSnapshot(config, modelBinding);
  const cliRuntime = process.platform === 'linux' && cliGrants && Object.keys(cliGrants).length && installation ? new GatewayCliAppsRuntime(cliGrants, configuration, extensionSandbox, paths, installation) : undefined;
  const extensionScope = () => (currentWorkspaceScope()?.projectPath ?? roots.workspaceRoot) === roots.workspaceRoot;
  const pluginSkills = () => [...agentPlugins?.skills() ?? [], ...cliRuntime?.skills() ?? []];
  if (options.scopedHttpTools && config.data.tools.web.enable && (config.data.tools.web.fetch.useJinaReader || config.data.tools.web.useProxy && config.data.network.proxy)) throw new GatewayIsolationError('scoped direct HTTP requires deferred Jina and proxy routes to be disabled');
  const scopedShell = options.scopedExecTools && config.data.tools.exec.enable ? await createGatewayScopedShell(config, roots, isolation.source, paths, !!options.pilot) : null;
  if (!options.pilot?.shared) await saveConfig(config);
  const usageLedger = await GatewayUsageLedger.open(join(roots.configRoot, 'llm_usage.sqlite3'));
  const store = await openSessionStore({ workspace: roots.workspaceRoot, sessionsRoot: roots.stateRoot, generationExclusions: ['_ts_gateway_media'] }).catch(async error => { await usageLedger.close(); throw error; }), bus = new MessageBus<AgentRuntime>(), provider = new OpenAIChatProvider({ apiBase: endpoint.href.replace(/\/$/, ''), apiKey: options.apiKey, defaultModel: options.model, disableRedirects: Boolean(options.pilot), idleTimeoutMs: options.pilot ? 120000 : 5000, requestTimeoutMs: options.pilot ? 120000 : 10000 });
  const additionalProviders = (additionalBindings ?? []).map(binding => new OpenAIChatProvider({ apiBase: binding.providerBase, apiKey: binding.apiKey, defaultModel: options.model, disableRedirects: Boolean(options.pilot), idleTimeoutMs: options.pilot ? 120000 : 5000, requestTimeoutMs: options.pilot ? 120000 : 10000 }));
  const modelRuntime = new DevelopmentModelRuntime(modelBinding, provider, additionalProviders, usageLedger, oauth);
  const defaults = { defaultWorkspace: roots.workspaceRoot, defaultRestrictToWorkspace: config.data.tools.restrictToWorkspace, environment: {}, authorizeProject: (path: string) => paths.project(path) }, context = new ContextBuilder(roots.workspaceRoot, { environment: {}, disabled: config.data.agents.defaults.disabledSkills, authorizeRead, livePluginDocuments: () => extensionScope() ? pluginSkills() : [] });
  const builtinSkillsDirectory = fileURLToPath(new URL('../../resources/skills/', import.meta.url));
  const isBuiltinPath = (path: string) => path === builtinSkillsDirectory.replace(/\/$/u, '') || path.startsWith(builtinSkillsDirectory);
  const authorizeBuiltinRead = async (path: string) => { await paths.project(roots.workspaceRoot); if (!isBuiltinPath(path) || await canonicalStoragePath(path) !== path || ((await lstat(path)).isFile() && (await lstat(path)).nlink > 1)) throw new GatewayIsolationError('builtin resource is outside the installed resource grant'); };
  let dream: Dream | undefined;
  const files = new WorkspaceFiles({ workspace: roots.workspaceRoot, restrictToWorkspace: config.data.tools.restrictToWorkspace, mediaDirectory: join(roots.configRoot, 'media'), builtinSkillsDirectory, extraReadAllowedDirectories: [builtinSkillsDirectory], authorizeRead: path => isBuiltinPath(path) ? authorizeBuiltinRead(path) : authorizeRead(path), authorizeWrite: path => paths.write(path), authorizeBuiltinRead }), tools = new ToolRegistry(options.scopedFileTools && config.data.tools.file.enable ? createFileTools(files).map(tool => ['write_file', 'edit_file', 'apply_patch'].includes(tool.name)
    ? { ...tool, execute: (args, signal) => dream ? dream.coordinateFileWrite(() => tool.execute(args, signal), signal) : tool.execute(args, signal) }
    : tool) : []);
  if (scopedShell) tools.register(scopedShell);
  if (options.scopedHttpTools && config.data.tools.web.enable) tools.register(createHttpTool({ policy: new OutboundNetworkPolicy({ allowedCidrs: config.data.tools.ssrfWhitelist, ...(options.pilot ? { allowedOrigins: options.pilot.services.httpOrigins } : {}) }), ...(config.data.tools.web.userAgent ? { headers: { 'User-Agent': config.data.tools.web.userAgent } } : {}) }));
  const detachMcp = mcpRuntime ? bus.admission.registerPendingWork(() => mcpRuntime.connecting) : undefined;
  const dataDirectory = join(roots.configRoot, 'runtime-data');
  let archiver: OrdinaryMemoryArchiver | undefined;
  const subagents = subagentsAllowed ? new GatewaySubagents({ sessions: store.state, admission: bus.admission, context, dataDirectory,
    concurrency: Math.min(128, config.data.agents.defaults.maxConcurrentSubagents), maxIterations: config.data.agents.defaults.maxToolIterations,
    maxResultChars: config.data.agents.defaults.maxToolResultChars, archive: { archive: (spec, signal) => archiver!.archive(spec, signal) }, changed: async (owner, status) => { await chat?.notifySubagent(owner, status); }, announce: async (owner, status, signal, confirmedSummary) => await chat?.deliverSubagent(owner, status, signal, confirmedSummary) ?? false }) : undefined;
  const loop = new AgentLoop({ bus, state: store.state, context, dataDirectory, workspaceScopes: new WorkspaceScopeResolver(defaults), tools,
    toolsForTurn: (session, message, base, runtime, scope) => {
      if (message.metadata._automation_turn) return base;
      if (message.channel !== 'websocket') {
        return channelDeliveryAllowed && channels?.hasActive(message.channel) && automations?.cronSupported && session.policy.persist
          ? withCronTool(base, automations, session.key, session.generation, config.data.agents.defaults.timezone, { channel: message.channel, chatId: message.chatId, metadata: message.metadata })
          : base;
      }
      const extensions = scope.projectPath === roots.workspaceRoot;
      const mcp = extensions ? mcpRuntime?.toolsForTurn(base, message.metadata.mcp_presets) ?? base : base;
      const available = extensions ? cliRuntime?.toolsForTurn(mcp, message.metadata.cli_apps) ?? mcp : mcp;
      const cron = automations?.cronSupported && session.policy.persist
        ? withCronTool(available, automations, session.key, session.generation, config.data.agents.defaults.timezone) : available;
      return subagents ? withSubagentTool(cron, base, subagents, session, message, runtime, scope) : cron;
    },
    runtimeContext: async message => { const extensions = message.channel === 'websocket' && extensionScope(); const mcp = extensions ? mcpRuntime?.context(message.metadata.mcp_presets) : undefined, cli = extensions ? cliRuntime?.context(message.metadata.cli_apps) : undefined; const raw = message.metadata._runtime_context_blocks, quotes = Array.isArray(raw) ? raw.flatMap(block => object(block) && ['webui_quote', 'webui_automation_creation'].includes(String(block.source)) && typeof block.content === 'string' ? [{ source: String(block.source), content: block.content }] : []) : [], mentions = sessionMentionsRuntimeContext(message.metadata.session_mentions); return [...quotes, ...mentions ? [mentions] : [], ...mcp ? [mcp] : [], ...cli ? [cli] : []]; }, runtimeForSession: async (session, message) => configuration.run(async current => {
      await agentPlugins?.refresh(current);
      await cliRuntime?.refresh(current);
      return modelRuntime.resolve(current, { metadata: session.metadata, hasMedia: message.media.length > 0, environment: configuration.environment });
    }), maxIterations: config.data.agents.defaults.maxToolIterations, maxToolResultChars: config.data.agents.defaults.maxToolResultChars, retry: { mode: config.data.agents.defaults.providerRetryMode } });
  const localAttachments = new GatewayLocalAttachments({ authorizeRead, home: roots.configRoot, mediaDirectory: join(roots.configRoot, 'media') });
  let localResources: GatewayLocalResources | undefined, dreamSchedule: GatewayDreamSchedule | undefined;
  let health: Awaited<ReturnType<typeof startGatewayHealthListener>> | undefined;
  let marketplace: GatewaySkillsMarketplace | undefined, skillInstall: GatewaySkillInstall | undefined;
  let automations: GatewayAutomations | undefined;
  let workspaceOwner: GatewayWorkspaces | undefined;
  let channels: GatewayChannels | undefined;
  let channelDelivery: GatewayChannelDelivery | undefined;
  let transcription: GatewayTranscription | undefined, sessionCommands: GatewaySessionCommands | undefined, background: GatewayBackground | undefined, previews: GatewayFilePreviews | undefined, uploads: GatewayAttachments | undefined, media: GatewayMedia | undefined, chat: GatewayChat | undefined, gateway: GatewayHttp | undefined, webui: GatewayWebUI | undefined, starPrompt: GatewayStarPrompt | undefined, detachStar: (() => void) | undefined;
  const settle = async () => {
    detachMcp?.();
    const outcomes: PromiseSettledResult<unknown>[] = await Promise.allSettled([health?.close(), channels?.close(), mcpRuntime?.close(), cliRuntime?.close(), dreamSchedule?.close(), dream?.close(), automations?.close(), subagents?.close()]);
    outcomes.push(...await Promise.allSettled([localResources?.close(), webui?.close(), background?.close(), skillInstall?.close(), marketplace?.close()]));
    outcomes.push(...(gateway ? await Promise.allSettled([gateway.close()]) : await Promise.allSettled([chat?.close(), background?.close(), uploads?.close(), media?.close(), previews?.close(), localAttachments.close(), transcription?.close()])));
    outcomes.push(...await Promise.allSettled([sessionCommands?.close()]));
    detachStar?.(); outcomes.push(...await Promise.allSettled([starPrompt?.close(), loop.close(), tools.close(), oauth?.close(), modelRuntime.close(), provider.close(), ...additionalProviders.map(value => value.close())])); outcomes.push(...await Promise.allSettled([store.close(), usageLedger.close()]));
    const errors = outcomes.filter((result): result is PromiseRejectedResult => result.status === 'rejected'); if (errors.length) throw new AggregateError(errors.map(result => result.reason), 'development gateway cleanup failed');
  };
  try {
    if (options.localResources) localResources = await GatewayLocalResources.open({ ...options.localResources, directory: options.pilot ? join(dirname(options.pilot.profile), 'local-client') : join(roots.configRoot, 'webui') });
    const journal = await MemoryJournal.open(roots.workspaceRoot, { allowedRoot: roots.workspaceRoot, stateDirectory: roots.stateRoot });
    if (dreamAllowed) {
      dream = new Dream({ workspace: roots.workspaceRoot, stateRoot: roots.stateRoot, write: path => paths.write(path), storage: path => paths.storage(path),
        context: readMemory => context.buildDreamSystemPrompt(readMemory),
        model: () => configuration.run(current => {
          const defaults = current.data.agents.defaults;
          const metadata = sessionModelSelectionMetadata({ basePreset: defaults.dream.modelOverride, reasoningEffort: null, codexFastMode: null });
          return { runtime: modelRuntime.resolve(current, { metadata, usageSource: 'dream', environment: configuration.environment }), maxIterations: defaults.maxToolIterations };
        }),
      });
      await dream.recover().catch(() => { console.warn('Dream transaction requires attention; its pending state was retained.'); });
    }
    archiver = new OrdinaryMemoryArchiver(journal);
    sessionCommands = new GatewaySessionCommands({ state: store.state, configuration, runtime: modelRuntime, context, defaults, journal, archiver, bus });
    const statusCommands = new GatewayStatusCommands({ configuration, runtime: modelRuntime, state: store.state, version: options.version, estimate: (session, history, signal) => estimateGatewayStatusPrompt(context, session, history, defaults, signal) });
    const helpCommands = new GatewayHelpCommands(configuration.environment, Boolean(dream), localTriggersAllowed), modelCommands = new GatewayModelCommands(configuration, modelRuntime), sessionAccess = new GatewaySessionAccess(store.state);
    uploads = await GatewayAttachments.create(join(options.pilot?.shared ? dirname(options.pilot.profile) : roots.configRoot, 'staging'));
    media = await GatewayMedia.create(join(roots.configRoot, 'media'), store.state, defaults, { localAttachments, authorizeRead, requireSettled: options.pilot?.shared }); chat = new GatewayChat(loop, store.state, bus, { mcpRuntime, cliRuntime, pairingCommands: new GatewayPairingCommands(configuration, () => webui?.broadcastPairing()), webuiDefaultRestriction: () => workspaceOwner ? workspaceOwner.defaultRestrictToWorkspace() : Promise.resolve(true), localAttachments, sessionCommands, statusCommands, dream, subagents, automationChat: cronAllowed, ...(localTriggersAllowed ? { localTriggers: () => automations! } : {}), helpCommands, sessionAccess, modelCommands, streaming: true, uploads, media, workspaceDefaults: defaults });
    await subagents?.recover();
    const skills = await GatewaySkills.create({ configuration, workspace: roots.workspaceRoot, builtinDirectory: fileURLToPath(new URL('../../resources/skills/', import.meta.url)), context, environment: {}, pluginDocuments: pluginSkills });
    marketplace = new GatewaySkillsMarketplace({ ...options.marketplace, allowedCidrs: config.data.tools.ssrfWhitelist, origins: () => skills.marketplaceOrigins(), npxAvailable: () => configuration.run(current => mcpCommandAvailable('npx', current, { PATH: '/usr/bin:/bin' }, { command: path => paths.command(path) })) });
    skillInstall = new GatewaySkillInstall({ marketplace, skills, workspace: roots.workspaceRoot, authorizeWrite: path => paths.write(path), allowRemote: () => configuration.run(current => current.data.tools.webuiAllowRemotePackageInstall) });
    starPrompt = new GatewayStarPrompt(join(roots.configRoot, 'webui', 'star-prompt.json')); const reminder = starPrompt;
    detachStar = bus.on('turn_completed', async event => { const turn = event.context.metadata.webui_turn_id; if (event.outcome === 'completed' && event.context.channel === 'websocket' && !event.context.metadata._automation_turn && typeof turn === 'string') { try { await reminder.completed(turn); } catch { console.warn('Could not persist WebUI invitation usage'); } } });
    const sidebar = new GatewaySidebarState(join(roots.configRoot, 'webui', 'sidebar-state.json'), store.state), workspaces = workspaceOwner = new GatewayWorkspaces(join(roots.configRoot, 'webui', 'workspace-state.json'), defaults, authorizeRead), temporary = new GatewayTemporaryChats(loop, store.state, roots.workspaceRoot, bus, { mcpRuntime, cliRuntime, subagents: Boolean(subagents), helpCommands, modelCommands, sessionAccess, uploads, media, localAttachments });
    background = new GatewayBackground(configuration, { uploads });
    transcription = new GatewayTranscription(configuration, bindings.map(binding => binding.providerBase), bus.admission);
    automations = new GatewayAutomations({ configRoot: roots.configRoot, workspaceRoot: roots.workspaceRoot, authorize: path => paths.automation(path), sessions: store.state, defaults, ...(cronAllowed ? { cron: { admission: bus.admission, ...(channelDeliveryAllowed ? { external: (name: string) => channels?.hasActive(name) === true } : {}),
      submit: (turn, signal) => turn.destination && channelDelivery ? channelDelivery.submit(turn, signal) : chat!.submitAutomation(turn, signal) } } : {}), ...(localTriggersAllowed ? { localTriggers: { admission: bus.admission, submit: (turn, signal) => chat!.submitAutomation(turn, signal), profile: options.pilot?.profile } } : {}) });
    const subagentReads = subagents ? new GatewaySubagentReads(store.state, subagents, defaults) : undefined;
    let channelSettings: GatewayChannelSettings | undefined;
    if (Object.keys(channelAccess).length) {
      const { sendProgress, sendToolHints, showReasoning, showCompactionNotices } = config.data.channels;
      channels = new GatewayChannels(channelConfig, { python: options.pilot?.pythonExecutable ?? options.channelFixture!.python, directory: roots.configRoot, workspace: roots.workspaceRoot, connects: channelConnect, channelProxy: options.pilot?.services.channelProxy, policy: { sendProgress, sendToolHints, showReasoning, showCompactionNotices }, toolHintMaxLength: config.data.agents.defaults.toolHintMaxLength, sendMaxRetries: config.data.channels.sendMaxRetries, pairingChanged: () => webui?.broadcastPairing(), bus, loop, commands: new GatewayChannelCommands({ sessions: store.state, loop, help: helpCommands, models: modelCommands, status: statusCommands, commands: sessionCommands }), authorizeMedia: authorizeRead, transcribe: (path, signal) => transcription!.transcribeFile(path, signal) }, options.protectedStartup);
      channelSettings = new GatewayChannelSettings(configuration, channelAccess, channelConnect, channels);
      if (channelDeliveryAllowed) channelDelivery = new GatewayChannelDelivery(channels, store.state, loop, bus);
    }
    const connectExtensions = async () => {
      await cliRuntime?.refresh(config);
      if (agentPlugins) await agentPlugins.refresh(config);
      else await mcpRuntime?.apply(config.data.tools.mcpServers);
    };
    if (!options.protectedStartup) await connectExtensions();
    const settings = await GatewaySettings.create(configuration, { mcpRuntime, agentPlugins, cliRuntime, channelSettings, liveWebsocketAddress: Boolean(options.pilot), channelState: name => channels?.state(name), oauth, providerProxy, dreamSupported: Boolean(dream), oauthMetadata: options.oauthMetadata, listenerHosts: healthIdentity ? operatorListenerHosts : undefined, releaseMetadata: options.releaseMetadata, installation, cliCatalog: options.cliCatalog, mcpCommandPath: '/usr/bin:/bin', authorizeCommand: path => paths.command(path), authorizeRead, onPairingChanged: () => webui?.broadcastPairing(), usageLedger, transcriptionUpdates: true, background, version: options.version, workspaces, scopedHttpTools: options.scopedHttpTools === true, scopedExecTools: options.scopedExecTools === true, scopedFileTools: options.scopedFileTools === true, developmentRuntimeUpdates: true, developmentProviderUpdates: true, activeProviderKeys: ['openai'], developmentModelRuntime: modelRuntime, modelReferences: store.state, onRuntimeModelChanged: (model, modelPreset) => { bus.publishNowait({ kind: 'runtime_model_changed', model, modelPreset }); }, onModelReferencesRenamed: keys => chat!.notifyModelReferences(keys), modelCatalogBindings: bindings }), mutations = new GatewayMutations(chat, { localResources, skillInstall, automations, subagents: subagentReads, onSidebarUpdated: state => webui?.broadcastSidebar(state), admission: bus.admission, sidebar, workspaces, skills, starPrompt, settings, hasAutomations: async () => false });
    previews = new GatewayFilePreviews(store.state, defaults, { authorizeRead, mediaDirectory: join(roots.configRoot, 'media') });
    webui = new GatewayWebUI({ transcription, chat, temporary, mutations, previews, localAttachments });
    const resumeStartup = options.protectedStartup ? bus.admission.pauseBeforeStart() : undefined;
    gateway = await startGatewayHttp({ admission: bus.admission, pilot: options.pilot, webui: options.pilot ? webui : undefined, localResources, localAssets: options.localAssets, marketplace, automations, subagents: subagentReads, transcription, maximumMessageBytes, secret: options.secret, version: options.version, port: options.port, commands: helpCommands, chat, attachments: uploads, media, localAttachments, skills, reads: new GatewayReads(store.state, defaults, media, (key, generation) => chat!.runningTurn(key, generation) ?? temporary.runningTurn(key, generation), options.pilot?.shared), sidebar, workspaces, settings, previews });
    if (options.pilot && !options.pilot.shared && object(config.data.channels.websocket)) { config.data.channels.websocket.port = Number(new URL(gateway.url).port); config.data.channels.websocket.host = '127.0.0.1'; await saveConfig(config); }
    if (!options.protectedStartup) { await automations.start(); await subagents?.restoreNotices(); }
    if (healthIdentity) health = await startGatewayHealthListener({ host: config.data.gateway.host, port: config.data.gateway.port, identity: healthIdentity, status: () => ({ ready: true, websocket: 'running', maintenance: bus.admission.paused }) });
    if (dream) dreamSchedule = await GatewayDreamSchedule.open({ path: join(roots.stateRoot, 'dream-schedule.json'), authorize: path => paths.storage(path), timezone: config.data.agents.defaults.timezone, config: config.data.agents.defaults.dream, owner: dream, admission: bus.admission });
    let closing: Promise<void> | undefined, activating: Promise<void> | undefined;
    const activate = async () => {
      if (!resumeStartup) return;
      activating ??= (async () => {
        await connectExtensions();
        channels?.start(channelConfig);
        await automations!.start();
        await subagents?.restoreNotices();
        resumeStartup();
      })();
      await activating;
    };
    return { gateway, roots, activate, maintenance: () => loop.maintenance(), ...(health ? { operatorUrl: health.url } : {}), internal: { webui, attachments: uploads, background, dream, subagents, maximumMessageBytes }, close() { closing ??= settle(); return closing; } };
  } catch (error) { await settle().catch(() => {}); throw error; }
}
