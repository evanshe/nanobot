import { GatewayStatusCommands } from './status-command.ts';
import { estimateAgentPromptBytes } from '../agent/requests.ts';
import { isPathWithin } from '../security/paths.ts';
import { validateWorkspaceScopePayload, withWorkspaceScope, WorkspaceScopeError } from '../security/workspace.ts';
import { GatewayReadError } from './reads.ts';
import { GatewayHelpCommands } from './help-command.ts';
import { GatewayBackground } from './background.ts';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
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
import { WorkspaceScopeResolver } from '../security/workspace.ts';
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
export type DevelopmentGatewayOptions = { enabled: boolean; source: GatewayRoots; target: GatewayRoots; secret: string; version: string; providerBase: string; model: string; apiKey?: string; additionalProviders?: readonly { providerBase: string; apiKey?: string }[]; port?: number };
/** Explicit test/development composition only. No CLI default, selectable pilot or core admission. */
export async function startIsolatedDevelopmentGateway(options: DevelopmentGatewayOptions): Promise<{ gateway: GatewayHttp; roots: GatewayRoots; internal: { webui: GatewayWebUI; attachments: GatewayAttachments; background: GatewayBackground }; close(): Promise<void> }> {
  if (options.enabled !== true) throw new GatewayIsolationError('TypeScript development runtime requires explicit opt-in');
  if (!options.secret?.trim() || !options.version || options.version.length > 80 || /[^\x20-\x7e]/.test(options.version) || !options.model?.trim() || options.model.length > 200 || /[^\x20-\x7e]/.test(options.model)) throw new TypeError('explicit development authentication/version/model is required');
  if (options.port !== undefined && (!Number.isSafeInteger(options.port) || options.port < 0 || options.port > 65535)) throw new RangeError('invalid development listener port');
  const validateEndpoint = (value: string) => { const endpoint = new URL(value); if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new GatewayIsolationError('development provider must be an explicit HTTP loopback fixture'); return endpoint; };
  if ((options.additionalProviders?.length ?? 0) > 31) throw new GatewayIsolationError('development transport registry exceeds thirty-two fixtures');
  const endpoint = validateEndpoint(options.providerBase), additionalBindings = options.additionalProviders?.map(value => ({ providerBase: validateEndpoint(value.providerBase).href.replace(/\/$/, ''), apiKey: value.apiKey ?? '' }));
  const bindings = [{ providerBase: endpoint.href.replace(/\/$/, ''), apiKey: options.apiKey ?? '' }, ...additionalBindings ?? []]; if (new Set(bindings.map(value => JSON.stringify(value))).size !== bindings.length) throw new GatewayIsolationError('duplicate development transport binding');
  const isolation = await validateGatewayIsolation(options.source, options.target), roots = isolation.target, configPath = join(roots.configRoot, 'config.json');
  let existing = false; try { await lstat(configPath); existing = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const configOptions = { home: roots.configRoot, userHome: roots.configRoot, env: {}, timezone: 'UTC' }, config = await loadConfig(configPath, configOptions);
  if (existing && await canonicalStoragePath(config.workspacePath) !== roots.workspaceRoot) throw new GatewayIsolationError('development config workspace does not match isolated target');
  for (const path of new Set(Object.values(roots))) { await mkdir(path, { recursive: true, mode: 0o700 }); await chmod(path, 0o700); }
  await validateGatewayIsolation(isolation.source, roots);
  config.data.agents.defaults.workspace = roots.workspaceRoot; if (!existing) { config.data.agents.defaults.provider = 'openai'; config.data.agents.defaults.model = options.model; config.data.agents.defaults.modelPreset = null; config.data.agents.defaults.fallbackModels = []; } config.data.agents.defaults.dream.enabled = false; config.data.agents.defaults.langfuseEnabled = false;
  config.data.gateway.host = '127.0.0.1'; config.data.gateway.heartbeat.enabled = false;
  config.data.tools.webuiAllowRemotePackageInstall = false; config.data.tools.restrictToWorkspace = true; config.data.tools.exec.enable = false; config.data.tools.file.enable = false; config.data.tools.my.enable = false; config.data.tools.cliApps.enable = false; config.data.tools.web.enable = false; config.data.tools.imageGeneration.enabled = false; config.data.tools.mcpServers = {}; config.data.transcription.enabled = false;
  for (const value of Object.values(config.data.channels)) if (object(value) && typeof value.enabled === 'boolean') value.enabled = false;
  if (!existing) { config.data.providers.openai.apiBase = endpoint.href.replace(/\/$/, ''); config.data.providers.openai.apiKey = options.apiKey ?? ''; }
  const configuration = new GatewayConfiguration(configPath, configOptions), modelBinding = Object.freeze({ providerBase: endpoint.href.replace(/\/$/, ''), apiKey: options.apiKey ?? '', ...(additionalBindings ? { additionalBindings } : {}) }); developmentModelChainSnapshot(config, modelBinding); await saveConfig(config);
  const store = await openSessionStore({ workspace: roots.workspaceRoot, sessionsRoot: roots.stateRoot }), bus = new MessageBus<AgentRuntime>(), provider = new OpenAIChatProvider({ apiBase: endpoint.href.replace(/\/$/, ''), apiKey: options.apiKey, defaultModel: options.model, idleTimeoutMs: 5000, requestTimeoutMs: 10000 });
  const additionalProviders = (additionalBindings ?? []).map(binding => new OpenAIChatProvider({ apiBase: binding.providerBase, apiKey: binding.apiKey, defaultModel: options.model, idleTimeoutMs: 5000, requestTimeoutMs: 10000 }));
  const modelRuntime = new DevelopmentModelRuntime(modelBinding, provider, additionalProviders);
  const defaults = { defaultWorkspace: roots.workspaceRoot, defaultRestrictToWorkspace: true, environment: {} }, context = new ContextBuilder(roots.workspaceRoot, { environment: {}, disabled: config.data.agents.defaults.disabledSkills });
  const loop = new AgentLoop({ bus, state: store.state, context, dataDirectory: join(roots.configRoot, 'runtime-data'), workspaceScopes: new WorkspaceScopeResolver(defaults), tools: { definitions: [], validate: () => ['development tools are disabled'], execute: async () => { throw new Error('development tools are disabled'); } }, runtimeContext: async message => { const raw = message.metadata._runtime_context_blocks, quotes = Array.isArray(raw) ? raw.flatMap(block => object(block) && block.source === 'webui_quote' && typeof block.content === 'string' ? [{ source: block.source, content: block.content }] : []) : [], mentions = sessionMentionsRuntimeContext(message.metadata.session_mentions); return [...quotes, ...mentions ? [mentions] : []]; }, runtimeForSession: async (session, message) => configuration.run(current => modelRuntime.resolve(current, { metadata: session.metadata, hasMedia: message.media.length > 0, environment: configuration.environment })), maxIterations: config.data.agents.defaults.maxToolIterations, maxToolResultChars: config.data.agents.defaults.maxToolResultChars, retry: { mode: config.data.agents.defaults.providerRetryMode } });
  let background: GatewayBackground | undefined, previews: GatewayFilePreviews | undefined, uploads: GatewayAttachments | undefined, media: GatewayMedia | undefined, chat: GatewayChat | undefined, gateway: GatewayHttp | undefined, webui: GatewayWebUI | undefined, starPrompt: GatewayStarPrompt | undefined, detachStar: (() => void) | undefined;
  const settle = async () => {
    const outcomes: PromiseSettledResult<unknown>[] = gateway ? await Promise.allSettled([gateway.close(), webui?.close(), background?.close()]) : await Promise.allSettled([webui?.close(), chat?.close(), background?.close(), uploads?.close(), media?.close(), previews?.close()]);
    detachStar?.(); outcomes.push(...await Promise.allSettled([starPrompt?.close(), loop.close(), provider.close(), ...additionalProviders.map(value => value.close())])); outcomes.push(...await Promise.allSettled([store.close()]));
    const errors = outcomes.filter((result): result is PromiseRejectedResult => result.status === 'rejected'); if (errors.length) throw new AggregateError(errors.map(result => result.reason), 'development gateway cleanup failed');
  };
  try {
    const statusCommands = new GatewayStatusCommands({ configuration, runtime: modelRuntime, state: store.state, version: options.version, estimate: async (session, history, signal) => {
      signal?.throwIfAborted();
      try {
        const scope = await validateWorkspaceScopePayload(session.metadata.workspace_scope, defaults);
        if (!scope.restrictToWorkspace || !isPathWithin(roots.workspaceRoot, scope.projectPath)) throw new GatewayReadError(501, 'only restricted projects within the configured development workspace are implemented');
        return await withWorkspaceScope(scope, async () => { const transcript = await context.buildTranscript({ history, currentMessage: '[token-probe]', sessionSummary: object(session.metadata._last_summary) && typeof session.metadata._last_summary.text === 'string' ? { text: session.metadata._last_summary.text, last_active: typeof session.metadata._last_summary.last_active === 'string' ? session.metadata._last_summary.last_active : session.updatedAt } : null }, { projectWorkspace: scope.projectPath, channel: 'websocket', includeMemory: session.policy.persist, hasCron: false }); signal?.throwIfAborted(); return estimateAgentPromptBytes(transcript); });
      } catch (error) { if (error instanceof WorkspaceScopeError) throw new GatewayReadError(error.status, error.message); throw error; }
    } });
    const helpCommands = new GatewayHelpCommands(configuration.environment), modelCommands = new GatewayModelCommands(configuration, modelRuntime), sessionAccess = new GatewaySessionAccess(store.state);
    uploads = await GatewayAttachments.create(join(roots.configRoot, 'staging')); media = await GatewayMedia.create(join(roots.configRoot, 'media'), store.state, defaults); chat = new GatewayChat(loop, store.state, bus, { statusCommands, helpCommands, sessionAccess, modelCommands, streaming: true, uploads, media, workspaceDefaults: defaults });
    const skills = await GatewaySkills.create({ configuration, workspace: roots.workspaceRoot, builtinDirectory: fileURLToPath(new URL('../../resources/skills/', import.meta.url)), context, environment: {} });
    starPrompt = new GatewayStarPrompt(join(roots.configRoot, 'webui', 'star-prompt.json')); const reminder = starPrompt;
    detachStar = bus.on('turn_completed', async event => { const turn = event.context.metadata.webui_turn_id; if (event.outcome === 'completed' && event.context.channel === 'websocket' && typeof turn === 'string') { try { await reminder.completed(turn); } catch { console.warn('Could not persist WebUI invitation usage'); } } });
    const sidebar = new GatewaySidebarState(join(roots.configRoot, 'webui', 'sidebar-state.json'), store.state), workspaces = new GatewayWorkspaces(join(roots.configRoot, 'webui', 'workspace-state.json'), defaults), temporary = new GatewayTemporaryChats(loop, store.state, roots.workspaceRoot, bus, { modelCommands, sessionAccess });
    background = new GatewayBackground(configuration, { uploads });
    const settings = await GatewaySettings.create(configuration, { background, version: options.version, workspaces, developmentRuntimeUpdates: true, developmentProviderUpdates: true, activeProviderKeys: ['openai'], developmentModelRuntime: modelRuntime, modelReferences: store.state, onRuntimeModelChanged: (model, modelPreset) => { bus.publishNowait({ kind: 'runtime_model_changed', model, modelPreset }); }, onModelReferencesRenamed: keys => chat!.notifyModelReferences(keys), modelCatalogBases: bindings.map(binding => binding.providerBase) }), mutations = new GatewayMutations(chat, { admission: bus.admission, sidebar, workspaces, skills, starPrompt, settings, hasAutomations: async () => false });
    previews = new GatewayFilePreviews(store.state, defaults, { mediaDirectory: join(roots.configRoot, 'media') });
    webui = new GatewayWebUI({ chat, temporary, mutations, previews });
    gateway = await startGatewayHttp({ secret: options.secret, version: options.version, port: options.port, commands: helpCommands, chat, attachments: uploads, media, skills, reads: new GatewayReads(store.state, defaults, media), sidebar, workspaces, settings, previews });
    let closing: Promise<void> | undefined;
    return { gateway, roots, internal: { webui, attachments: uploads, background }, close() { closing ??= settle(); return closing; } };
  } catch (error) { await settle().catch(() => {}); throw error; }
}
