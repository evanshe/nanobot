import type { GatewaySubagents } from './subagents.ts';
import type { SubagentOwner, SubagentStatus } from './subagent-status.ts';
import { prepareTriggerCommand } from './trigger-command.ts';
import type { GatewayAutomations } from './automations.ts';
import type { GatewayCliAppsRuntime } from './cli-apps-runtime.ts';
import type { GatewayMcpRuntime } from './mcp-runtime.ts';
import { messageToolMentions, rejectDeferredMessage } from './message-capabilities.ts';
import { referenceNonImageAttachments } from '../agent/media.ts';
import { canonicalDisplayFacts } from './history-backfill.ts';
import type { GatewayLocalAttachments, AttachmentScopeGrant } from './local-attachments.ts';
import type { SessionRecord } from '../session/records.ts';
import { readSessionModelSelection, SessionModelSelectionError } from '../session/model-selection.ts';
import { recoveryStateFromMetadata, runtimeCheckpointIsWellFormed, subagentReportId } from '../session/recovery.ts';
import type { GatewayRunningTurn } from './lifecycle-events.ts';
import { goalState, retryStatusFrame } from './lifecycle-events.ts';
import type { GatewaySessionCommands } from './session-commands.ts';
import type { Dream } from '../agent/dream.ts';
import { dreamCompletion, prepareDreamCommand } from './dream-command.ts';
import { gatewayCommandRequest } from './help-command.ts';
import type { GatewayCommandRequest, InvalidMediaCommand, GatewayHelpCommands } from './help-command.ts';
import { webuiQuoteRuntimeContext } from '../session/quote.ts';
import { InboundMessage } from '../bus/index.ts';
import { object } from '../config/decoder.ts';
import { parseGatewayMessageAttachments } from './attachments.ts';
import type { GatewayMessageAttachment as ChatAttachment, GatewayAttachments, StagedAttachment } from './attachments.ts';
import { validateGatewayAttachmentBatch } from './media.ts';
import type { GatewayMedia } from './media.ts';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AutomationTurnFailure } from './cron.ts';
import { automationSessionGeneration } from './automation-models.ts';
import type { AutomationTurn } from './cron.ts';
import { automationCreationContext, subagentAnnouncement } from '../agent/context.ts';
import { RuntimeMaintenanceError } from '../bus/admission.ts';
import { AgentLoopCancellation } from '../agent/loop.ts';
import type { AgentLoop, AgentRuntime } from '../agent/loop.ts';
import type { MessageBus, OutboundMessage } from '../bus/index.ts';
import { HistoryFact } from '../session/history.ts';
import { stripThink } from '../session/records.ts';
import type { SessionState } from '../session/state.ts';
import { projectToolValue } from './tool-events.ts';
import { GatewayResponseSources } from './response-sources.ts';
import { gatewayUsage, storedGatewayUsage } from './usage.ts';
import type { GatewayPairingCommands } from './pairing-command.ts';
import type { GatewayStatusCommands } from './status-command.ts';
import { newSession } from '../session/records.ts';
import { commitCommandDisplay, commitStatusDisplay } from './command-display.ts';
import type { GatewaySessionAccess } from './session-access.ts';
import type { GatewayModelCommands } from './model-command.ts';
import { runtimeModelFrame, turnModelFrame } from './model-events.ts';
import { GatewayReadError, websocketSessionKey } from './reads.ts';
import { isPathWithin } from '../security/paths.ts';
import { defaultWorkspaceScope, validateWorkspaceScopePayload, WorkspaceScopeError } from '../security/workspace.ts';
import type { WorkspaceDefaults, WorkspaceScope } from '../security/workspace.ts';
import type { ConfigObject } from '../config/decoder.ts';
class GatewayWorkspaceError extends GatewayReadError {}
type StreamTurn = { source?: ConfigObject; turn: string; generation: string; sequence: number; answer: string; reasoning: string; answerStart: number | null; reasoningStart: number | null; ended: boolean; segment: number; sources: GatewayResponseSources; inputIds: readonly string[]; error?: unknown };
type QueuedInput = { turn: string; controller: AbortController; task?: Promise<void>; ready: Promise<void>; admit: () => void };
type PreparedChatInput = { localPaths: readonly string[]; session: SessionRecord; media: readonly StagedAttachment[]; mentions: ConfigObject[]; mediaUrls: Awaited<ReturnType<GatewayMedia['descriptors']>> };
type QueuedCompact = { turn: string; controller: AbortController; task?: Promise<void> };
type ChatPresentation = Readonly<{ authenticatedWebui: boolean; modelControl: boolean; sessionMentions: unknown; quotedContext: ReturnType<typeof webuiQuoteRuntimeContext>; automationIntent?: boolean; toolMentions?: ConfigObject }>;
export type ChatPeer = { send(frame: ConfigObject): void };
/** Development client adapter; the supplied loop/bus must be dedicated to this listener. */
export class GatewayChat {
  readonly #inputs = new Map<string, QueuedInput[]>();
  readonly #running = new Map<string, GatewayRunningTurn>();
  readonly #compacts = new Map<string, QueuedCompact[]>();
  readonly #resetControllers = new Map<string, AbortController>(); readonly #sessionCommands?: GatewaySessionCommands;
  readonly #priority = new Map<string, { chat: string; peer: ChatPeer; controller: AbortController; task?: Promise<void> }>();
  readonly #pairingCommands?: GatewayPairingCommands; readonly #statusCommands?: Pick<GatewayStatusCommands, 'prepare'>; readonly #helpCommands?: GatewayHelpCommands; readonly #sessionAccess?: GatewaySessionAccess; readonly #modelCommands?: GatewayModelCommands; readonly #loop: AgentLoop; readonly #state: SessionState; readonly #bus: MessageBus<AgentRuntime>;
  readonly #mcpRuntime?: GatewayMcpRuntime;
  readonly #cliRuntime?: GatewayCliAppsRuntime;
  readonly #dream?: Dream; readonly #subagents?: GatewaySubagents; readonly #automationChat: boolean; readonly #localTriggers?: () => GatewayAutomations;
  readonly #dreamNotifications = new Map<string, { chat: string; controller: AbortController }>();
  readonly #operations = new Set<Promise<void>>(); readonly #detachPendingWork: () => void;
  readonly #retired = new WeakSet<ChatPeer>(); readonly #connections = new Set<ChatPeer>(); readonly #subscribers = new Map<string, Set<ChatPeer>>();
  readonly #controls = new Set<string>();
  readonly #activeTurns = new Map<string, string>(); readonly #active = new Map<string, Promise<void>>(); readonly #turnControllers = new Map<string, AbortController>();
  readonly #pump: Promise<void>; readonly #controller = new AbortController();
  readonly #localAttachments?: GatewayLocalAttachments; readonly #uploads?: GatewayAttachments; readonly #media?: GatewayMedia; readonly #streaming: boolean; readonly #streams = new Map<string, StreamTurn>();
  readonly #webuiDefaultRestriction?: () => Promise<boolean>; readonly #workspaceDefaults?: WorkspaceDefaults; readonly #draftScopes = new Map<string, ConfigObject | undefined>();
  readonly #barriers = new Map<string, () => void>(); readonly #detachModelEvents: () => void;
  #closed = false;
  constructor(loop: AgentLoop, state: SessionState, bus: MessageBus<AgentRuntime>, options: { cliRuntime?: GatewayCliAppsRuntime; mcpRuntime?: GatewayMcpRuntime; dream?: Dream; subagents?: GatewaySubagents; automationChat?: boolean; localTriggers?: () => GatewayAutomations; pairingCommands?: GatewayPairingCommands; webuiDefaultRestriction?: () => Promise<boolean>; localAttachments?: GatewayLocalAttachments; sessionCommands?: GatewaySessionCommands; statusCommands?: Pick<GatewayStatusCommands, 'prepare'>; helpCommands?: GatewayHelpCommands; sessionAccess?: GatewaySessionAccess; modelCommands?: GatewayModelCommands; streaming?: boolean; uploads?: GatewayAttachments; media?: GatewayMedia; workspaceDefaults?: WorkspaceDefaults } = {}) {
    this.#mcpRuntime = options.mcpRuntime; this.#cliRuntime = options.cliRuntime; this.#dream = options.dream; this.#subagents = options.subagents; this.#automationChat = options.automationChat === true; this.#localTriggers = options.localTriggers; this.#pairingCommands = options.pairingCommands; this.#localAttachments = options.localAttachments; this.#sessionCommands = options.sessionCommands; this.#statusCommands = options.statusCommands; this.#helpCommands = options.helpCommands; this.#sessionAccess = options.sessionAccess; this.#modelCommands = options.modelCommands; this.#loop = loop; this.#state = state; this.#bus = bus; this.#streaming = options.streaming === true; this.#uploads = options.uploads; this.#media = options.media; if (Boolean(this.#uploads) !== Boolean(this.#media)) throw new TypeError('chat media requires both upload and media owners');
    this.#webuiDefaultRestriction = options.webuiDefaultRestriction; this.#workspaceDefaults = options.workspaceDefaults ? { ...options.workspaceDefaults, environment: { ...options.workspaceDefaults.environment } } : undefined;
    this.#detachPendingWork = bus.admission.registerPendingWork(() => this.#operations.size > 0);
    // This dedicated bus has one channel adapter; temporary streams share its outbound projection.
    const detachAdmission = bus.on('turn_runtime_admitted', event => {
      if (event.context.channel !== 'websocket') return;
      return bus.publishEvent({ kind: 'turn_model_updated', model: event.runtime.modelName, modelPreset: event.runtime.modelPreset, contextWindowTokens: event.runtime.contextWindowTokens }, event.context.channel, event.context.chatId, event.context.metadata);
    });
    const detachStatus = bus.on('turn_run_status_changed', event => {
      if (event.context.channel !== 'websocket') return;
      const stream = this.#streams.get(event.context.chatId), turn = event.context.metadata.webui_turn_id;
      if (stream && stream.turn === turn && stream.generation === event.context.sessionGeneration) {
        if (event.status === 'running' && event.startedAt != null) this.#running.set(event.context.chatId, { generation: stream.generation, turn: stream.turn, startedAt: event.startedAt });
        else if (event.status === 'idle' && this.#running.get(event.context.chatId)?.turn === turn) this.#running.delete(event.context.chatId);
      }
      return bus.publishEvent({ kind: 'goal_status', status: event.status, startedAt: event.startedAt }, event.context.channel, event.context.chatId, event.context.metadata);
    });
    const detachRuntime = bus.on('runtime_model_changed', event => bus.publishEvent({ kind: 'runtime_model_updated', model: event.model, modelPreset: event.modelPreset }, 'websocket', '*'));
    this.#detachModelEvents = () => { detachAdmission(); detachStatus(); detachRuntime(); };
    this.#pump = (async () => { while (!this.#controller.signal.aborted) { try { await this.#deliver(await bus.consumeOutbound(this.#controller.signal)); } catch (error) { if (!this.#controller.signal.aborted) throw error; } } })();
  }
  async #flush(): Promise<void> {
    const id = randomUUID();
    const done = new Promise<void>(resolve => this.#barriers.set(id, resolve));
    await this.#bus.publishOutbound({ channel: 'gateway-barrier', chatId: id, content: '', metadata: {} }); await done;
  }
  async #fact(chat: string, stream: StreamTurn, kind: 'answer_fragment' | 'answer_segment' | 'reasoning_fragment' | 'reasoning_segment' | 'progress' | 'tool_activity' | 'file_activity' | 'model_request' | 'compaction' | 'answer', frame: ConfigObject): Promise<void> {
    const phase = kind.startsWith('reasoning') ? 'reasoning' : ['progress', 'tool_activity', 'file_activity', 'model_request', 'compaction'].includes(kind) ? 'activity' : 'answer';
    if (['answer_fragment', 'answer_segment'].includes(kind)) frame = { ...frame, response_input_ids: [...stream.inputIds] };
    if (kind === 'answer_fragment' || kind === 'answer_segment') frame = { ...frame, stream_id: `${stream.turn}:${stream.segment}`, ...stream.sources.metadata() };
    if (kind === 'answer_segment' && stream.source) frame = { ...frame, source: stream.source };
    const sequence = ++stream.sequence, created = Date.now();
    const { event: _event, ...content } = frame;
    await this.#state.appendHistory(`websocket:${chat}`, [new HistoryFact(kind, content, { turnId: stream.turn, phase, sequence, createdAtMs: created })], stream.generation);
    this.#broadcast(chat, { ...frame, turn_id: stream.turn, turn_phase: phase, turn_seq: sequence, created_at_ms: created });
  }
  async #endReasoning(chat: string, stream: StreamTurn): Promise<void> {
    if (stream.reasoningStart === null) return;
    await this.#fact(chat, stream, 'reasoning_segment', { event: 'reasoning_end', text: stream.reasoning, text_from_seq: stream.reasoningStart });
    stream.reasoningStart = null; stream.reasoning = '';
  }
  async #deliver(message: OutboundMessage<AgentRuntime>): Promise<void> {
    if (message.channel === 'gateway-barrier') { this.#barriers.get(message.chatId)?.(); this.#barriers.delete(message.chatId); return; }
    if (message.channel === 'websocket' && message.chatId === '*' && message.event?.kind === 'runtime_model_updated') {
      const frame = runtimeModelFrame(message.event); if (frame) for (const peer of this.#connections) { try { peer.send(frame); } catch { this.detach(peer); } } return;
    }
    const stream = this.#streams.get(message.chatId), event = message.event;
    if (!stream || stream.error || message.channel !== 'websocket' || message.metadata.webui_turn_id !== stream.turn || !event) return;
    try {
      if (event.kind === 'model_request' && event.phase === 'started') stream.inputIds = [...event.responseInputIds ?? []];
      if (event.kind === 'turn_model_updated') { const frame = turnModelFrame(event); if (frame) this.#broadcast(message.chatId, frame); }
      else if (event.kind === 'goal_status') { if (['running', 'idle'].includes(event.status)) this.#broadcast(message.chatId, { event: 'goal_status', status: event.status, turn_id: stream.turn, ...(event.status === 'running' && event.startedAt != null ? { started_at: event.startedAt } : {}) }); }
      else if (event.kind === 'retry_status') this.#broadcast(message.chatId, retryStatusFrame(event, stream.turn));
      else if (event.kind === 'context_compaction') { const frame = { event: 'context_compaction', compaction_id: event.compactionId, phase: event.phase, ...(event.reason == null ? {} : { reason: event.reason }) }; if (event.phase === 'started') this.#broadcast(message.chatId, frame); else await this.#fact(message.chatId, stream, 'compaction', frame); }
      else if (event.kind === 'model_request' && !this.#streaming) { if (event.phase === 'started') this.#broadcast(message.chatId, { event: 'retry_status', turn_id: stream.turn, state: 'cleared', attempt: 1, error_kind: 'unknown' }); }
      else if (!this.#streaming) return;
      else if (event.kind === 'response_source') stream.sources.update(event.source, event.content);
      else if (event.kind === 'stream_delta') {
        stream.sources.delta(event.content);
        await this.#endReasoning(message.chatId, stream);
        stream.answerStart ??= stream.sequence + 1; stream.answer += event.content;
        await this.#fact(message.chatId, stream, 'answer_fragment', { event: 'delta', text: event.content });
      } else if (event.kind === 'stream_end') {
        await this.#endReasoning(message.chatId, stream);
        await this.#fact(message.chatId, stream, 'answer_segment', { event: 'stream_end', text: event.content, text_from_seq: stream.answerStart ?? stream.sequence + 1, ...(event.resuming ? { resuming: true } : {}), ...(event.mergeNext ? { merge_next: true } : {}) });
        stream.sources.end(event.mergeNext === true); if (!event.mergeNext) stream.segment++;
        stream.answer = ''; stream.answerStart = null; stream.ended = true;
      } else if (event.kind === 'progress' && event.reasoningDelta) {
        stream.reasoningStart ??= stream.sequence + 1; stream.reasoning += event.content;
        await this.#fact(message.chatId, stream, 'reasoning_fragment', { event: 'reasoning_delta', text: event.content });
      } else if (event.kind === 'model_request') {
        if (event.phase !== 'started') await this.#endReasoning(message.chatId, stream);
        await this.#fact(message.chatId, stream, 'model_request', { event: 'model_request', request_id: event.requestId, run_id: event.runId, sequence: event.sequence, phase: event.phase, request_usage: gatewayUsage(event.requestUsage), ...(event.phase === 'started' ? { response_input_ids: [...event.responseInputIds ?? []] } : {}), ...(event.usage ? { usage: gatewayUsage(event.usage) } : {}), round_usages: (event.roundUsages ?? []).map(value => gatewayUsage(value)), ...(event.contextWindowTokens === undefined ? {} : { context_window_tokens: event.contextWindowTokens }) });
        if (event.phase === 'started') this.#broadcast(message.chatId, { event: 'retry_status', turn_id: stream.turn, state: 'cleared', attempt: 1, error_kind: 'unknown' });
      }
      else if ((event.kind === 'file_edit' || event.kind === 'progress') && event.fileEditEvents?.length) await this.#fact(message.chatId, stream, 'file_activity', { event: 'file_edit', edits: structuredClone(event.fileEditEvents) });
      else if (event.kind === 'progress' && event.toolEvents?.length) await this.#fact(message.chatId, stream, event.toolHint ? 'tool_activity' : 'progress', { event: 'message', text: event.content, kind: event.toolHint ? 'tool_hint' : 'progress', tool_events: projectToolValue(event.toolEvents) });
      else if (event.kind === 'progress' && event.content && !event.reasoning) await this.#fact(message.chatId, stream, 'progress', { event: 'message', text: event.content, kind: 'progress' });
    } catch (error) { stream.error = error; await this.#loop.stopSession(`websocket:${message.chatId}`); }
  }
  async attachmentScope(chat: string | null, raw: unknown, signal: AbortSignal): Promise<AttachmentScopeGrant> {
    if (!this.#workspaceDefaults) throw new GatewayReadError(503, 'attachment workspace owner unavailable');
    if (chat !== null && !websocketSessionKey(`websocket:${chat}`)) throw new GatewayReadError(400, 'invalid attachment request');
    if (chat !== null && this.#controls.has(chat)) throw new GatewayReadError(409, 'session control is active');
    const header = chat === null ? null : await this.#state.readHeader(`websocket:${chat}`, signal); signal.throwIfAborted();
    if (header && (!header.policy.persist || header.metadata.session_type !== undefined && header.metadata.session_type !== 'conversation')) throw new GatewayReadError(404, 'session not found');
    const staged = chat === null ? undefined : this.#draftScopes.get(chat), selected = await this.#workspaceScope(header ? header.metadata.workspace_scope : staged ?? raw, true);
    if (!selected) throw new GatewayReadError(503, 'attachment workspace owner unavailable');
    if (raw !== undefined) { const requested = await this.#workspaceScope(raw, true); if (requested?.projectPath !== selected.projectPath) throw new GatewayWorkspaceError(409, 'project_locked'); }
    signal.throwIfAborted(); if (this.#closed || chat !== null && this.#controls.has(chat)) throw new GatewayReadError(409, 'attachment scope unavailable');
    return { scope: selected, generation: header?.generation ?? null };
  }
  runningTurn(key: string, generation: string): GatewayRunningTurn | null { const value = this.#running.get(key.slice('websocket:'.length)); return value?.generation === generation ? { ...value } : null; }
  #sessionUpdated(chat: string, scope: string): void { for (const peer of this.#connections) { try { peer.send({ event: 'session_updated', chat_id: chat, scope }); } catch { this.detach(peer); } } }
  connect(peer: ChatPeer): void { if (this.#closed || this.#retired.has(peer)) throw new GatewayReadError(503, 'gateway chat connection is closed'); this.#connections.add(peer); }
  attach(peer: ChatPeer, chat: string): void { this.connect(peer); const peers = this.#subscribers.get(chat) ?? new Set(); peers.add(peer); this.#subscribers.set(chat, peers); }
  detach(peer: ChatPeer): void { this.#retired.add(peer); this.#connections.delete(peer); for (const query of this.#priority.values()) if (query.peer === peer) query.controller.abort(new AgentLoopCancellation('Status owner disconnected', false)); for (const [chat, peers] of this.#subscribers) { peers.delete(peer); if (!peers.size) this.#subscribers.delete(chat); } }
  async notifyModelReferences(keys: readonly string[]): Promise<void> { for (const key of keys) if (websocketSessionKey(key)) { const header = await this.#state.readHeader(key); if (!header?.policy.persist || this.#closed) continue; const chat = key.slice('websocket:'.length); if (header.metadata._webui_preset_draft) this.#broadcast(chat, { event: 'session_updated', scope: 'metadata' }); else this.#sessionUpdated(chat, 'metadata'); } }
  #broadcast(chat: string, frame: ConfigObject, origin?: ChatPeer): void { for (const peer of this.#subscribers.get(chat) ?? []) if (peer !== origin) { try { peer.send({ ...frame, chat_id: chat }); } catch { this.detach(peer); } } }
  async #workspaceScope(raw: unknown, canChangeProject = false): Promise<WorkspaceScope | null> {
    const defaults = this.#workspaceDefaults;
    if (!defaults) { if (raw !== undefined) throw new GatewayWorkspaceError(501, 'chat workspace selection is not implemented'); return null; }
    try {
      const expected = await defaultWorkspaceScope(defaults.defaultWorkspace, defaults.defaultRestrictToWorkspace, defaults), selected = await validateWorkspaceScopePayload(raw, canChangeProject && this.#webuiDefaultRestriction ? { ...defaults, defaultRestrictToWorkspace: await this.#webuiDefaultRestriction() } : defaults);
      const expanded = selected.accessMode !== expected.accessMode || selected.projectPath !== expected.projectPath && (!expected.restrictToWorkspace || !await isPathWithin(selected.projectPath, expected.projectPath, defaults));
      if (expanded && !defaults.authorizeProject) throw new GatewayReadError(501, 'only restricted projects within the configured development workspace are implemented');
      if (expanded && !canChangeProject) throw new GatewayReadError(403, 'project selection is unavailable for this connection');
      return selected;
    } catch (error) { if (error instanceof WorkspaceScopeError || error instanceof GatewayReadError) throw new GatewayWorkspaceError(error.status, error.message); throw error; }
  }
  dispatch(peer: ChatPeer, client: string, fallback: string, value: ConfigObject, authenticatedWebui = false): Promise<void> {
    const operation = this.#dispatch(peer, client, fallback, value, authenticatedWebui).catch(error => {
      if (!(error instanceof GatewayWorkspaceError)) throw error;
      const chat = value.chat_id ?? fallback;
      peer.send({ event: 'error', detail: 'workspace_scope_rejected', reason: error.message, ...(value.type !== 'new_chat' && typeof chat === 'string' && websocketSessionKey(`websocket:${chat}`) ? { chat_id: chat } : {}), ...(typeof value.request_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.request_id) ? { request_id: value.request_id } : {}), ...(typeof value.turn_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.turn_id) ? { turn_id: value.turn_id } : {}) });
    }); this.#operations.add(operation);
    void operation.finally(() => this.#operations.delete(operation)).catch(() => {}); return operation;
  }
  async #dispatch(peer: ChatPeer, client: string, fallback: string, value: ConfigObject, authenticatedWebui: boolean): Promise<void> {
    if (this.#closed) throw new GatewayReadError(503, 'gateway chat is closing');
    rejectDeferredMessage(value, this.#automationChat && authenticatedWebui && value.webui === true, Boolean(this.#mcpRuntime), Boolean(this.#cliRuntime));
    this.connect(peer);
    const type = value.type ?? 'message';
    if (type !== 'attach') { try { this.#bus.admission.check(); } catch (error) { if (error instanceof RuntimeMaintenanceError) throw new GatewayReadError(503, error.message); throw error; } }
    if (type === 'new_chat') {
      const request = value.request_id;
      if (request !== undefined && (typeof request !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(request))) throw new GatewayReadError(400, 'invalid chat request_id');
      if (Object.keys(value).some(name => !['type', 'request_id', 'workspace_scope'].includes(name))) throw new GatewayReadError(501, 'chat creation options are not implemented');
      const scope = await this.#workspaceScope(value.workspace_scope, authenticatedWebui); if (this.#closed) throw new GatewayReadError(503, 'gateway chat is closing');
      if (this.#draftScopes.size >= 256) throw new GatewayReadError(503, 'staged chat capacity exceeded');
      const chat = randomUUID(); this.#draftScopes.set(chat, scope?.metadata());
      this.attach(peer, chat); peer.send({ event: 'attached', chat_id: chat, ...(request === undefined ? {} : { request_id: request }) }); if (scope) peer.send({ event: 'session_updated', chat_id: chat, scope: 'metadata', workspace_scope: scope.payload() }); return;
    }
    if (type === 'fork_chat') {
      const request = value.request_id;
      if (request !== undefined && (typeof request !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(request))) throw new GatewayReadError(400, 'invalid chat request_id');
      if (Object.keys(value).some(name => !['type', 'request_id', 'source_chat_id', 'before_user_index', 'title'].includes(name))) throw new GatewayReadError(501, 'fork options are not implemented');
      const source = value.source_chat_id, index = value.before_user_index;
      if (typeof source !== 'string' || !websocketSessionKey(`websocket:${source}`)) throw new GatewayReadError(400, 'invalid source_chat_id');
      if (!Number.isSafeInteger(index) || Number(index) < 0) throw new GatewayReadError(400, 'invalid before_user_index');
      if (value.title !== undefined && typeof value.title !== 'string') throw new GatewayReadError(400, 'invalid fork title');
      if (this.#active.has(source) || this.#compacts.has(source) || this.#inputs.has(source) || this.#controls.has(source)) throw new GatewayReadError(409, 'fork source has an active turn');
      this.#controls.add(source);
      try {
      const key = `websocket:${source}`, header = await this.#state.readHeader(key);
      if (!header || !header.policy.persist || header.metadata.session_type !== undefined && header.metadata.session_type !== 'conversation' || header.metadata._webui_preset_draft) throw new GatewayReadError(404, 'session not found');
      if (header.metadata._ts_gateway_media !== undefined && !this.#media) throw new GatewayReadError(501, 'media fork owner is unavailable');
      let title = typeof value.title === 'string' ? value.title.trim().replace(/^(title|标题)\s*[:：]\s*/i, '').trim().replace(/^['"`“”‘’]+|['"`“”‘’]+$/g, '') : '';
      title = stripThink(title).replace(/\s+/gu, ' ').trim().replace(/[。.!！?？,，;；:]+$/u, '');
      const chars = [...title]; if (chars.length > 60) title = chars.slice(0, 59).join('').trimEnd() + '…';
      const chat = randomUUID(), fork = await this.#state.fork(key, `websocket:${chat}`, Number(index), { title, historyProjection: target => canonicalDisplayFacts(target.key, target.messages), ...(this.#media ? { metadataProjection: (source: SessionRecord, target: SessionRecord) => this.#media!.forkMetadata(source, target) } : {}) });
      if (!fork) throw new GatewayReadError(400, 'invalid fork source or index');
      this.attach(peer, chat); peer.send({ event: 'attached', chat_id: chat, ...(request === undefined ? {} : { request_id: request }) }); return;
      } finally { this.#controls.delete(source); }
    }
    const chat = value.chat_id ?? fallback;
    if (typeof chat !== 'string' || !websocketSessionKey(`websocket:${chat}`)) throw new GatewayReadError(400, 'invalid chat_id');
    const key = `websocket:${chat}`;
    if (type === 'attach') {
      const session = await this.#state.readHeader(key);
      if (!session && !this.#draftScopes.has(chat) || session && (!session.policy.persist || session.metadata.session_type !== undefined && session.metadata.session_type !== 'conversation' || session.metadata._webui_preset_draft && !authenticatedWebui)) throw new GatewayReadError(404, 'session not found');
      const metadata = session?.metadata ?? {}; let selection;
      try { selection = readSessionModelSelection(metadata); } catch (error) { if (!(error instanceof SessionModelSelectionError)) throw error; selection = { basePreset: null, reasoningEffort: null, codexFastMode: null }; }
      const usage = storedGatewayUsage(metadata._last_usage), recovery = recoveryStateFromMetadata(metadata), running = session ? this.runningTurn(key, session.generation) : null;
      this.attach(peer, chat); peer.send({ event: 'attached', chat_id: chat, model_preset: selection.basePreset, model_options: { reasoning_effort: selection.reasoningEffort, codex_fast_mode: selection.codexFastMode }, ...(usage ? { usage } : {}), ...(recovery ? { recovery_state: recovery } : {}), ...(authenticatedWebui ? { live_turn_ids: running ? [running.turn] : [] } : {}) });
      if (session) peer.send({ event: 'goal_state', chat_id: chat, goal_state: goalState(metadata) });
      if (running) peer.send({ event: 'goal_status', chat_id: chat, turn_id: running.turn, status: 'running', started_at: running.startedAt });
      return;
    }
    if (type === 'set_workspace_scope') {
      if (!this.#workspaceDefaults) throw new GatewayWorkspaceError(501, 'chat workspace selection is not implemented');
      if (Object.keys(value).some(name => !['type', 'chat_id', 'workspace_scope'].includes(name))) throw new GatewayReadError(501, 'workspace update options are not implemented');
      if (this.#active.has(chat) || this.#compacts.has(chat) || this.#inputs.has(chat) || this.#controls.has(chat)) throw new GatewayWorkspaceError(409, 'chat_running');
      const release = this.#bus.admission.activity(); this.#controls.add(chat);
      try {
        const header = await this.#state.readHeader(key);
        if (header && (!header.policy.persist || header.metadata.session_type !== undefined && header.metadata.session_type !== 'conversation' || header.metadata._webui_preset_draft && !authenticatedWebui)) throw new GatewayReadError(404, 'session not found');
        const scope = await this.#workspaceScope(value.workspace_scope ?? header?.metadata.workspace_scope ?? this.#draftScopes.get(chat), authenticatedWebui);
        if (!scope) throw new GatewayWorkspaceError(501, 'chat workspace selection is not implemented');
        if (this.#closed) throw new GatewayReadError(503, 'gateway chat is closing');
        if (header) {
          const current = await this.#workspaceScope(header.metadata.workspace_scope, authenticatedWebui);
          if (current?.projectPath !== scope.projectPath) throw new GatewayWorkspaceError(409, 'project_locked');
          await this.#state.updateMetadata(key, { workspace_scope: scope.metadata() }, { expectedGeneration: header.generation }); await this.#media?.revokeSession(key);
        } else { if (!this.#draftScopes.has(chat) && this.#draftScopes.size >= 256) throw new GatewayReadError(503, 'staged chat capacity exceeded'); this.#draftScopes.delete(chat); this.#draftScopes.set(chat, scope.metadata()); }
        if (header?.metadata._webui_preset_draft) this.#broadcast(chat, { event: 'session_updated', scope: 'metadata' }); else this.#sessionUpdated(chat, 'metadata');
        peer.send({ event: 'session_updated', chat_id: chat, scope: 'metadata', workspace_scope: scope.payload() }); return;
      } finally { this.#controls.delete(chat); release(); }
    }
    if (type !== 'message') throw new GatewayReadError(501, 'gateway action is not implemented');
    if (Object.keys(value).some(name => !['type', 'chat_id', 'content', 'turn_id', 'webui', 'media', 'locale', 'workspace_scope', 'session_mentions', 'quoted_context', 'intent', 'mcp_presets', 'cli_apps'].includes(name))) throw new GatewayReadError(501, 'message options are not implemented');
    if (value.intent !== undefined && (!this.#automationChat || !authenticatedWebui || value.webui !== true || value.intent !== 'create_automation')) throw new GatewayReadError(501, 'automation creation is unavailable');
    const automationIntent = value.intent === 'create_automation', toolMentions = messageToolMentions(value, authenticatedWebui && value.webui === true, this.#mcpRuntime, this.#cliRuntime);
    if (value.session_mentions !== undefined && (!authenticatedWebui || value.webui !== true || !this.#sessionAccess)) throw new GatewayReadError(authenticatedWebui && value.webui === true ? 501 : 403, authenticatedWebui && value.webui === true ? 'session reference owner is not implemented' : 'session references require an authenticated WebUI presentation');
    if (value.quoted_context !== undefined && (!authenticatedWebui || value.webui !== true)) throw new GatewayReadError(403, 'quoted context requires an authenticated WebUI presentation');
    const requestedScope = value.workspace_scope === undefined ? undefined : await this.#workspaceScope(value.workspace_scope, authenticatedWebui);
    if (value.locale !== undefined && (typeof value.locale !== 'string' || !value.locale || value.locale.length > 64)) throw new GatewayReadError(400, 'invalid command locale');
    const attachments = parseGatewayMessageAttachments(value.media);
    if (attachments.length) {
      if (!this.#uploads || !this.#media || attachments.some(item => item.path !== undefined) && !this.#localAttachments) throw new GatewayReadError(501, 'message attachment owner unavailable');
      await this.#media.validateUploaded(this.#uploads, peer, attachments.flatMap(item => item.reference === undefined ? [] : [item.reference]));
    }
    if (value.webui !== undefined && typeof value.webui !== 'boolean') throw new GatewayReadError(400, 'invalid presentation flag');
    if (typeof value.content !== 'string' || !value.content.trim() && !attachments.length || value.content.length > 256_000) throw new GatewayReadError(400, 'invalid message content');
    const turn = value.turn_id ?? randomUUID();
    if (typeof turn !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(turn)) throw new GatewayReadError(400, 'invalid turn_id');
    if (value.content.trim() === '/stop') {
      const input = attachments.length ? await this.#prepareChatInput(peer, chat, key, turn, value.content, attachments, new AbortController().signal, requestedScope, { authenticatedWebui, modelControl: false, sessionMentions: null, quotedContext: null }, false) : null;
      if (this.#resetControllers.has(chat) || this.#compacts.has(chat) || this.#inputs.has(chat)) { const header = await this.#state.readHeader(key); if (header?.metadata._webui_preset_draft && !authenticatedWebui) throw new GatewayReadError(404, 'session not found'); }
      const compacts = [...this.#cancelCompacts(chat, new AgentLoopCancellation('Session stopped', false)), ...this.#cancelInputs(chat, new AgentLoopCancellation('Session stopped', false))];
      this.#resetControllers.get(chat)?.abort(new AgentLoopCancellation('Session stopped', false));
      const pending = this.#turnControllers.get(chat); pending?.abort(new AgentLoopCancellation('Session stopped', false));
      let dreamStopped = false;
      for (const task of this.#dreamNotifications.values()) if (task.chat === chat) { task.controller.abort(); dreamStopped = true; }
      const count = await this.#loop.stopSession(key); await this.#subagents?.cancelParent(key); await Promise.allSettled(compacts);
      if (value.webui === true) peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: false, ...(input?.mediaUrls.length ? { media_urls: input.mediaUrls } : {}) });
      else peer.send({ event: 'message', chat_id: chat, text: count || pending || compacts.length || dreamStopped ? 'Stopped.' : 'No active task.' }); return;
    }
    if (this.#inputs.get(chat)?.some(entry => entry.turn === turn) || this.#compacts.get(chat)?.some(entry => entry.turn === turn) || this.#priority.has(`${chat}\0${turn}`) || this.#activeTurns.get(chat) === turn) throw new GatewayReadError(409, 'turn_id is already being admitted');
    let command: GatewayCommandRequest | InvalidMediaCommand | null = gatewayCommandRequest(value.content);
    if (command?.kind === 'trigger' && (!this.#localTriggers || !authenticatedWebui || attachments.length)) throw new GatewayReadError(501, 'Local trigger command is outside the available scope');
    if (command?.kind === 'dream' && (!this.#dream || attachments.length)) throw new GatewayReadError(501, 'Dream command is outside the available scope');
    if (command && attachments.length && command.kind !== 'status' && !(this.#active.has(chat) && (command.kind === 'help' || command.kind === 'model' || command.kind === 'pairing'))) {
      const header = await this.#state.readHeader(key), scope = await this.#workspaceScope(header ? header.metadata.workspace_scope : requestedScope?.metadata() ?? this.#draftScopes.get(chat), authenticatedWebui);
      const paths: string[] = [];
      for (const item of attachments) {
        if (item.path !== undefined) { if (!scope || !this.#localAttachments) throw new GatewayReadError(503, 'attachment workspace owner unavailable'); paths.push((await this.#localAttachments.inspect(peer, null, item.path, async () => ({ scope, generation: header?.generation ?? null }))).path); }
        else paths.push((await this.#media!.validateUploaded(this.#uploads!, peer, [item.reference!]))[0].path);
      }
      const normalized = new InboundMessage({ channel: 'websocket', chatId: chat, senderId: 'webui', content: value.content, media: paths }); await referenceNonImageAttachments(normalized);
      if (normalized.content !== value.content) command = gatewayCommandRequest(normalized.content) ?? { kind: 'invalid', command: '/' + command.kind, acceptsArguments: command.kind === 'model' || command.kind === 'pairing' };
    }
    if (command !== null) {
      if (command.kind === 'new' || command.kind === 'compact' ? !this.#sessionCommands : command.kind === 'status' ? !this.#statusCommands : command.kind === 'pairing' ? !this.#pairingCommands : command.kind === 'model' ? !this.#modelCommands : !this.#helpCommands) throw new GatewayReadError(501, 'command owner is not implemented');
    } else if (value.content.trimStart().startsWith('/')) throw new GatewayReadError(501, 'command is not implemented');
    if (command?.kind === 'compact') { await this.#compact(peer, chat, key, turn, value.content, typeof value.locale === 'string' ? value.locale : undefined, requestedScope, authenticatedWebui, structuredClone(value.session_mentions ?? null), attachments); return; }
    if (command?.kind === 'new') { await this.#reset(peer, chat, key, turn, value.content, typeof value.locale === 'string' ? value.locale : undefined, requestedScope, authenticatedWebui, attachments); return; }
    if (command?.kind === 'status') { await this.#priorityCommand(peer, chat, key, turn, value.content, typeof value.locale === 'string' ? value.locale : undefined, requestedScope, authenticatedWebui, structuredClone(value.session_mentions ?? null), attachments); return; }
    if ((command?.kind === 'help' || command?.kind === 'model' || command?.kind === 'pairing' || command?.kind === 'invalid') && this.#active.has(chat)) { await this.#priorityCommand(peer, chat, key, turn, value.content, typeof value.locale === 'string' ? value.locale : undefined, requestedScope, authenticatedWebui, structuredClone(value.session_mentions ?? null), attachments, command, authenticatedWebui && value.webui === true && turn.startsWith('webui-system:') && attachments.length === 0 && command.kind === 'model'); return; }
    if (command === null && !automationIntent && this.#running.has(chat) && !this.#compacts.has(chat) && !this.#controls.has(chat)) { const presentation: ChatPresentation = { authenticatedWebui, modelControl: false, sessionMentions: structuredClone(value.session_mentions ?? null), quotedContext: webuiQuoteRuntimeContext(value.quoted_context), automationIntent, toolMentions }; await this.#followup(peer, client, chat, key, turn, value.content, attachments, requestedScope, presentation); return; }
    if (this.#active.has(chat) || this.#compacts.has(chat) || this.#inputs.has(chat) || this.#controls.has(chat)) throw new GatewayReadError(409, 'chat already has an active turn');
    // Reserve before storage awaits so concurrent peers cannot admit two executions.
    const controller = new AbortController(); this.#turnControllers.set(chat, controller); this.#activeTurns.set(chat, turn);
    const presentation: ChatPresentation = { authenticatedWebui, modelControl: authenticatedWebui && value.webui === true && turn.startsWith('webui-system:') && attachments.length === 0, sessionMentions: structuredClone(value.session_mentions ?? null), quotedContext: webuiQuoteRuntimeContext(value.quoted_context), automationIntent, toolMentions };
    const task = command === null ? this.#execute(peer, client, chat, key, turn, value.content, attachments, controller.signal, requestedScope, presentation) : this.#executeCommand(peer, chat, key, turn, value.content, command, typeof value.locale === 'string' ? value.locale : undefined, controller.signal, requestedScope, presentation, attachments);
    this.#active.set(chat, task); void task.finally(() => { if (this.#active.get(chat) === task) this.#active.delete(chat); if (this.#turnControllers.get(chat) === controller) { this.#turnControllers.delete(chat); this.#activeTurns.delete(chat); } }).catch(() => {});
    await task;
  }
  #cancelInputs(chat: string, reason: Error): Promise<void>[] { const entries = this.#inputs.get(chat) ?? []; for (const entry of entries) entry.controller.abort(reason); return entries.flatMap(entry => entry.task ? [entry.task] : []); }
  async #followup(peer: ChatPeer, client: string, chat: string, key: string, turn: string, content: string, attachments: readonly ChatAttachment[], requestedScope: WorkspaceScope | null | undefined, presentation: ChatPresentation): Promise<void> {
    const entries = this.#inputs.get(chat) ?? []; if (entries.length >= 64 || [...this.#inputs.values()].reduce((count, values) => count + values.length, 0) >= 256) throw new GatewayReadError(503, 'pending input capacity exceeded');
    const prior = entries.at(-1)?.ready, preceding = Promise.allSettled([this.#active.get(chat), ...entries.map(entry => entry.task)]).then(() => {}); let admit!: () => void;
    const entry: QueuedInput = { turn, controller: new AbortController(), ready: new Promise(resolve => { admit = resolve; }), admit: () => admit() }; entries.push(entry); this.#inputs.set(chat, entries);
    const signal = entry.controller.signal;
    entry.task = (async () => {
      let stream: StreamTurn | undefined, outcome = 'completed', answer = ''; const detach = this.#bus.on('session_turn_started', async event => {
        if (event.context.sessionKey !== key || event.context.metadata.webui_turn_id !== turn) return;
        await preceding; signal.throwIfAborted(); const generation = event.context.sessionGeneration; if (!generation) throw new Error('followup turn has no admitted generation');
        stream = { turn, generation, sequence: 1, answer: '', reasoning: '', answerStart: null, reasoningStart: null, ended: false, segment: 0, sources: new GatewayResponseSources(), inputIds: [`user:${turn}`] }; this.#streams.set(chat, stream); this.#active.set(chat, entry.task!); this.#activeTurns.set(chat, turn); this.#turnControllers.set(chat, entry.controller);
      }), completed = this.#bus.on('turn_completed', event => { if (event.context.sessionKey === key && event.context.metadata.webui_turn_id === turn) outcome = event.outcome ?? 'completed'; });
      try {
        await this.#waitForPreceding(prior, signal);
        const { session, media, mentions, mediaUrls, localPaths } = await this.#prepareChatInput(peer, chat, key, turn, content, attachments, signal, requestedScope, presentation);
        const result = await this.#loop.processMessage(new InboundMessage({ sessionKeyOverride: key, sessionGeneration: session.generation, requireExistingSession: true, channel: 'websocket', chatId: chat, senderId: client, content, media: media.map(item => item.path), metadata: { webui_turn_id: turn, ...presentation.toolMentions, ...(localPaths.length ? { local_media_paths: [...localPaths] } : {}), ...(presentation.quotedContext || presentation.automationIntent ? { _runtime_context_blocks: [...presentation.quotedContext ? [presentation.quotedContext] : [], ...presentation.automationIntent ? [automationCreationContext()] : []] } : {}), ...(mentions.length ? { session_mentions: mentions } : {}), ...(object(session.metadata.workspace_scope) ? { workspace_scope: session.metadata.workspace_scope } : {}) } }), { signal, enableStreaming: this.#streaming, publishCompletion: true, allowInjection: !this.#cliRuntime && !this.#mcpRuntime, onInputAdmitted: () => {
          entry.admit(); const running = this.runningTurn(key, session.generation), receipt = { chat_id: chat, turn_id: turn, starts_turn: false, ...(running ? { waiting_for_model: true, active_turn_id: running.turn, started_at: running.startedAt } : {}) };
          if (this.#connections.has(peer)) { try { peer.send({ event: 'message_accepted', ...receipt, ...(mediaUrls.length ? { media_urls: mediaUrls } : {}) }); } catch { this.detach(peer); } }
          this.#broadcast(chat, { event: 'user_message', text: content, input_id: `user:${turn}`, ...receipt, ...presentation.toolMentions, ...(mentions.length ? { session_mentions: mentions } : {}), ...(mediaUrls.length ? { media_urls: mediaUrls } : {}) }, peer);
        } });
        answer = result?.content ?? '';
      } catch (error) { outcome = signal.aborted ? 'cancelled' : 'failed'; if (!stream && !signal.aborted) throw error; }
      finally { detach(); completed(); entry.admit(); }
      if (stream) await this.#finishStream(chat, key, turn, stream.generation, stream, answer, outcome);
    })();
    try { await entry.task; } finally { const current = this.#inputs.get(chat); if (current) { const index = current.indexOf(entry); if (index >= 0) current.splice(index, 1); if (!current.length) this.#inputs.delete(chat); } if (this.#active.get(chat) === entry.task) this.#active.delete(chat); if (this.#turnControllers.get(chat) === entry.controller) { this.#turnControllers.delete(chat); this.#activeTurns.delete(chat); } }
  }
  #cancelCompacts(chat: string, reason: Error): Promise<void>[] { const entries = this.#compacts.get(chat) ?? []; for (const entry of entries) entry.controller.abort(reason); return entries.flatMap(entry => entry.task ? [entry.task] : []); }
  async #waitForPreceding(previous: Promise<void> | undefined, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted(); if (!previous) return;
    await new Promise<void>((resolve, reject) => { const abort = () => reject(signal.reason), done = () => { signal.removeEventListener('abort', abort); signal.aborted ? reject(signal.reason) : resolve(); }; signal.addEventListener('abort', abort, { once: true }); void previous.then(done, done); });
  }
  async #compact(peer: ChatPeer, chat: string, key: string, turn: string, content: string, locale: string | undefined, requestedScope: WorkspaceScope | null | undefined, authenticatedWebui: boolean, rawMentions: unknown, attachments: readonly ChatAttachment[] = []): Promise<void> {
    if (this.#controls.has(chat)) throw new GatewayReadError(409, 'session control is active');
    const queue = this.#compacts.get(chat) ?? [];
    if (queue.length >= 64 || [...this.#compacts.values()].reduce((count, entries) => count + entries.length, 0) >= 256) throw new GatewayReadError(503, 'compaction queue capacity exceeded');
    const previous = queue.at(-1)?.task, initialActive = Promise.allSettled([this.#active.get(chat), ...(this.#inputs.get(chat) ?? []).map(entry => entry.task)]).then(() => {}), entry: QueuedCompact = { turn, controller: new AbortController() }; queue.push(entry); this.#compacts.set(chat, queue);
    const signal = entry.controller.signal;
    entry.task = (async () => {
      let accepted = false, generation: string | null = null, stream: StreamTurn | undefined, outcome = 'completed';
      try {
        const header = await this.#state.readHeader(key, signal);
        if (header && (!header.policy.persist || header.metadata.session_type !== undefined && header.metadata.session_type !== 'conversation' || header.metadata._webui_preset_draft && !authenticatedWebui)) throw new GatewayReadError(404, 'session not found');
        const scope = await this.#workspaceScope(header ? header.metadata.workspace_scope : requestedScope?.metadata() ?? this.#draftScopes.get(chat), authenticatedWebui);
        if (requestedScope && scope && requestedScope.projectPath !== scope.projectPath) throw new GatewayWorkspaceError(409, 'project_locked');
        const duplicate = await this.#state.snapshot(snapshot => snapshot.all("SELECT 1 FROM history_entries WHERE session_key=? AND (json_extract(record,'$.turn_id')=? OR json_extract(record,'$.content.input_id')=?) LIMIT 1", [key, turn, `user:${turn}`]), signal); if (duplicate.length) throw new GatewayReadError(409, 'turn_id was already accepted; recover committed history before submitting again');
        const mentions = rawMentions === null ? [] : await this.#sessionAccess!.normalizeMentions(rawMentions, key, signal); signal.throwIfAborted();
        // Once input admission starts its metadata/input write drains before cancellation returns.
        const input = attachments.length ? await this.#prepareChatInput(peer, chat, key, turn, content, attachments, signal, requestedScope, { authenticatedWebui, modelControl: false, sessionMentions: rawMentions, quotedContext: null }) : null;
        const session = input?.session ?? await this.#state.getWithInitialMetadata(key, scope ? { workspace_scope: scope.metadata() } : {}); generation = session.generation;
        if (!input) await this.#state.appendHistoryAndMutateMetadata(key, [new HistoryFact('input', { text: content, input_id: `user:${turn}`, ...(mentions.length ? { session_mentions: mentions } : {}) }, { turnId: turn, phase: 'user', sequence: 1, createdAtMs: Date.now() })], metadata => { delete metadata._webui_preset_draft; }, generation); accepted = true; this.#draftScopes.delete(chat); signal.throwIfAborted();
        if (this.#connections.has(peer)) { this.attach(peer, chat); peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: false, ...(input?.mediaUrls.length ? { media_urls: input.mediaUrls } : {}) }); } this.#broadcast(chat, { event: 'user_message', text: content, input_id: `user:${turn}`, turn_id: turn, starts_turn: false, ...(mentions.length ? { session_mentions: mentions } : {}), ...(input?.mediaUrls.length ? { media_urls: input.mediaUrls } : {}) }, peer);
        await this.#waitForPreceding(previous, signal); await this.#waitForPreceding(initialActive, signal); await this.#waitForPreceding(this.#active.get(chat), signal); signal.throwIfAborted();
        if (!entry.task) throw new Error('compaction task was not registered'); this.#active.set(chat, entry.task); this.#activeTurns.set(chat, turn); this.#turnControllers.set(chat, entry.controller);
        const current = await this.#state.read(key, signal); if (!current || current.generation !== generation) throw new GatewayReadError(409, 'compaction belongs to a replaced session');
        stream = { turn, generation, sequence: 1, answer: '', reasoning: '', answerStart: null, reasoningStart: null, ended: false, segment: 0, sources: new GatewayResponseSources(), inputIds: [`user:${turn}`] }; this.#streams.set(chat, stream);
        const reply = await this.#sessionCommands!.compact(current, turn, locale, signal); await this.#flush(); if (stream.error) throw stream.error;
        if (reply !== null) await this.#fact(chat, stream, 'answer', { event: 'message', text: reply, side_channel: true, response_input_ids: [`user:${turn}`] });
      } catch (error) { if (!accepted) throw error; outcome = signal.aborted ? 'cancelled' : 'failed'; await this.#flush(); }
      finally {
        try { if (accepted && generation) {
          // Even cancellation terminals stay behind the preceding physical turn's final display.
          await Promise.allSettled([previous, initialActive]);
          const sequence = (stream?.sequence ?? 1) + 1; await this.#state.appendHistory(key, [new HistoryFact('completion', { outcome }, { turnId: turn, phase: 'complete', sequence, createdAtMs: Date.now() })], generation); this.#broadcast(chat, { event: 'turn_end', outcome, turn_id: turn, turn_phase: 'complete', turn_seq: sequence }); this.#sessionUpdated(chat, 'thread');
        } } finally { if (stream && this.#streams.get(chat) === stream) this.#streams.delete(chat); }
      }
    })();
    try { await entry.task; } finally { const entries = this.#compacts.get(chat); if (entries) { const index = entries.indexOf(entry); if (index >= 0) entries.splice(index, 1); if (!entries.length) this.#compacts.delete(chat); } if (this.#active.get(chat) === entry.task) this.#active.delete(chat); if (this.#turnControllers.get(chat) === entry.controller) { this.#turnControllers.delete(chat); this.#activeTurns.delete(chat); } }
  }
  async #reset(peer: ChatPeer, chat: string, key: string, turn: string, content: string, locale: string | undefined, requestedScope: WorkspaceScope | null | undefined, authenticatedWebui: boolean, attachments: readonly ChatAttachment[] = []): Promise<void> {
    if (this.#controls.has(chat)) throw new GatewayReadError(409, 'session control is active');
    const controller = new AbortController(), signal = controller.signal, release = this.#bus.admission.activity(); this.#controls.add(chat); this.#resetControllers.set(chat, controller);
    try {
      const header = await this.#state.readHeader(key, signal);
      if (header && (!header.policy.persist || header.metadata.session_type !== undefined && header.metadata.session_type !== 'conversation' || header.metadata._webui_preset_draft && !authenticatedWebui)) throw new GatewayReadError(404, 'session not found');
      const scope = await this.#workspaceScope(header ? header.metadata.workspace_scope : requestedScope?.metadata() ?? this.#draftScopes.get(chat), authenticatedWebui);
      if (requestedScope && scope && requestedScope.projectPath !== scope.projectPath) throw new GatewayWorkspaceError(409, 'project_locked');
      const duplicate = await this.#state.snapshot(snapshot => snapshot.all("SELECT 1 FROM history_entries WHERE session_key=? AND json_extract(record,'$.turn_id')=? LIMIT 1", [key, turn]), signal);
      if (duplicate.length) throw new GatewayReadError(409, 'turn_id was already accepted; recover committed history before submitting again');
      signal.throwIfAborted(); if (this.#closed) throw new GatewayReadError(503, 'gateway chat is closing');
      const compacts = [...this.#cancelCompacts(chat, new AgentLoopCancellation('Session reset', false)), ...this.#cancelInputs(chat, new AgentLoopCancellation('Session reset', false))];
      this.#turnControllers.get(chat)?.abort(new AgentLoopCancellation('Session reset', false));
      const queries = [...this.#priority.values()].filter(query => query.chat === chat); for (const query of queries) query.controller.abort(new AgentLoopCancellation('Session reset', false));
      await this.#loop.stopSession(key, header ? { expectedGeneration: header.generation } : {}); await this.#subagents?.cancelParent(key); await Promise.allSettled([this.#active.get(chat), ...compacts, ...queries.map(query => query.task)]); signal.throwIfAborted();
      const session = await this.#state.read(key, signal) ?? newSession(key); if (scope) session.metadata.workspace_scope = scope.metadata();
      const input = attachments.length ? await this.#prepareChatInput(peer, chat, key, turn, content, attachments, signal, requestedScope, { authenticatedWebui, modelControl: false, sessionMentions: null, quotedContext: null }) : null;
      const display = await this.#sessionCommands!.reset(input?.session ?? session, turn, locale, signal); if (this.#media) await this.#media.revokeSession(key); else await this.#localAttachments?.revokeSession(key); this.#draftScopes.delete(chat);
      const current = input ? await this.#state.read(key, signal) : null, mediaUrls = input && current ? await this.#media!.retainResetInput(input.session, current, input.media.map(item => item.path), input.localPaths) : [];
      for (let index = 0; index < mediaUrls.length; index++) if (attachments[index].name) mediaUrls[index].name = attachments[index].name!;
      if (this.#closed || signal.aborted || !this.#connections.has(peer)) return;
      this.attach(peer, chat); peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: false, ...(mediaUrls.length ? { media_urls: mediaUrls } : {}) }); this.#broadcast(chat, { event: 'user_message', text: content, input_id: `user:${turn}`, turn_id: turn, starts_turn: false, ...(mediaUrls.length ? { media_urls: mediaUrls } : {}) }, peer); this.#broadcast(chat, display.reply); this.#broadcast(chat, display.end); this.#sessionUpdated(chat, 'thread');
    } finally { this.#resetControllers.delete(chat); this.#controls.delete(chat); release(); }
  }
  async #priorityCommand(peer: ChatPeer, chat: string, key: string, turn: string, content: string, locale: string | undefined, requestedScope: WorkspaceScope | null | undefined, authenticatedWebui: boolean, sessionMentions: unknown, attachments: readonly ChatAttachment[] = [], command?: Exclude<GatewayCommandRequest, { kind: 'status' | 'new' | 'compact' }> | InvalidMediaCommand, hidden = false): Promise<void> {
    const id = `${chat}\0${turn}`;
    if (this.#controls.has(chat) || this.#priority.has(id)) throw new GatewayReadError(409, 'session control or priority input is active');
    if (this.#closed) throw new GatewayReadError(503, 'gateway chat is closing');
    if (this.#priority.size >= 256) throw new GatewayReadError(503, 'priority command capacity exceeded');
    const release = this.#bus.admission.activity(), query: { chat: string; peer: ChatPeer; controller: AbortController; task?: Promise<void> } = { chat, peer, controller: new AbortController() }; this.#priority.set(id, query);
    const signal = query.controller.signal;
    query.task = (async () => {
      const existing = await this.#state.read(key, signal);
      if (existing && (!existing.policy.persist || existing.metadata.session_type !== undefined && existing.metadata.session_type !== 'conversation' || existing.metadata._webui_preset_draft && !authenticatedWebui)) throw new GatewayReadError(404, 'session not found');
      const scope = await this.#workspaceScope(existing ? existing.metadata.workspace_scope : requestedScope?.metadata() ?? this.#draftScopes.get(chat), authenticatedWebui);
      if (requestedScope && scope && requestedScope.projectPath !== scope.projectPath) throw new GatewayWorkspaceError(409, 'project_locked');
      const duplicate = await this.#state.snapshot(snapshot => snapshot.all("SELECT 1 FROM history_entries WHERE session_key=? AND (json_extract(record,'$.turn_id')=? OR json_extract(record,'$.content.input_id')=?) LIMIT 1", [key, turn, `user:${turn}`]), signal);
      if (duplicate.length) throw new GatewayReadError(409, 'turn_id was already accepted; recover committed history before submitting again');
      const mentions = sessionMentions === null ? [] : await this.#sessionAccess!.normalizeMentions(sessionMentions, key, signal), draft = existing ?? newSession(key); if (scope) draft.metadata.workspace_scope = scope.metadata();
      let prepared = command?.kind === 'invalid' ? this.#helpCommands!.invalid(command.command, command.acceptsArguments, locale) : command?.kind === 'model' ? await this.#modelCommands!.prepare(draft.metadata, command.args, locale) : command?.kind === 'help' ? await this.#helpCommands!.prepare(locale) : await this.#statusCommands!.prepare(draft, this.#active.has(chat) ? 1 : 0, locale, signal); signal.throwIfAborted();
      if (this.#closed) throw new GatewayReadError(503, 'gateway chat is closing');
      if (this.#connections.has(peer)) this.attach(peer, chat);
      const session = existing ?? await this.#state.getWithInitialMetadata(key, scope ? { workspace_scope: scope.metadata() } : {}, signal);
      const input = attachments.length ? await this.#prepareChatInput(peer, chat, key, turn, content, attachments, signal, requestedScope, { authenticatedWebui, modelControl: false, sessionMentions, quotedContext: null }) : null;
      if (command?.kind === 'pairing') prepared = await this.#pairingCommands!.prepare(command.args, locale, signal);
      const reply = await commitStatusDisplay(this.#state, session, prepared, content, turn, signal, mentions, input !== null, !hidden); this.#draftScopes.delete(chat); signal.throwIfAborted();
      if (this.#closed || !this.#connections.has(peer)) return;
      peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: false, ...(input?.mediaUrls.length ? { media_urls: input.mediaUrls } : {}) });
      if (!hidden) this.#broadcast(chat, { event: 'user_message', text: content, input_id: `user:${turn}`, turn_id: turn, starts_turn: false, ...(mentions.length ? { session_mentions: mentions } : {}), ...(input?.mediaUrls.length ? { media_urls: input.mediaUrls } : {}) }, peer);
      this.#broadcast(chat, reply); this.#sessionUpdated(chat, hidden ? 'metadata' : 'thread');
    })();
    try { await query.task; } finally { this.#priority.delete(id); release(); }
  }
  async #executeCommand(peer: ChatPeer, chat: string, key: string, turn: string, content: string, command: Exclude<GatewayCommandRequest, { kind: 'status' | 'new' | 'compact' }> | InvalidMediaCommand, locale: string | undefined, signal: AbortSignal, requestedScope: WorkspaceScope | null | undefined, presentation: ChatPresentation, attachments: readonly ChatAttachment[] = []): Promise<void> {
    const { authenticatedWebui } = presentation, hidden = command.kind === 'model' && presentation.modelControl;
    signal.throwIfAborted(); const existing = await this.#state.read(key, signal);
    if (existing && (!existing.policy.persist || existing.metadata.session_type !== undefined && existing.metadata.session_type !== 'conversation' || existing.metadata._webui_preset_draft && !authenticatedWebui)) throw new GatewayReadError(404, 'session not found');
    if (existing && (existing.metadata.pending_user_turn || existing.metadata.runtime_checkpoint)) throw new GatewayReadError(501, 'model command during recovery is not implemented');
    const scope = await this.#workspaceScope(existing ? existing.metadata.workspace_scope : requestedScope?.metadata() ?? this.#draftScopes.get(chat), authenticatedWebui);
    if (requestedScope && scope && requestedScope.projectPath !== scope.projectPath) throw new GatewayWorkspaceError(409, 'project_locked');
    const duplicate = await this.#state.snapshot(snapshot => snapshot.all("SELECT 1 FROM history_entries WHERE session_key=? AND (json_extract(record,'$.turn_id')=? OR json_extract(record,'$.content.input_id')=?) LIMIT 1", [key, turn, `user:${turn}`]), signal);
    if (duplicate.length) throw new GatewayReadError(409, 'turn_id was already accepted; recover committed history before submitting again');
    const mentions = presentation.sessionMentions === null ? [] : await this.#sessionAccess!.normalizeMentions(presentation.sessionMentions, key, signal);
    if (command.kind === 'dream' && scope?.projectPath !== this.#workspaceDefaults?.defaultWorkspace) throw new GatewayReadError(403, 'Dream is scoped to the default pilot workspace');
    let prepared = command.kind === 'dream' ? await prepareDreamCommand(this.#dream!, command.name, command.args, locale, signal)
      : command.kind === 'trigger' ? null
      : command.kind === 'invalid' ? this.#helpCommands!.invalid(command.command, command.acceptsArguments, locale)
      : command.kind === 'model' ? await this.#modelCommands!.prepare(existing?.metadata ?? {}, command.args, locale)
      : await this.#helpCommands!.prepare(locale);
    signal.throwIfAborted();
    if (this.#closed) throw new GatewayReadError(503, 'gateway chat is closing');
    const initial: ConfigObject = { ...(hidden ? { _webui_preset_draft: true, webui: true } : {}), ...(scope ? { workspace_scope: scope.metadata() } : {}) }, session = existing ?? await this.#state.getWithInitialMetadata(key, initial, signal); if (scope) session.metadata.workspace_scope = scope.metadata(); if (!hidden) delete session.metadata._webui_preset_draft;
    if (command.kind === 'trigger') {
      if (command.args.trim()) await this.#state.prepareInput(session);
      prepared = await prepareTriggerCommand(this.#localTriggers!(), key, session.generation, turn, command.args, locale, signal);
    }
    const input = attachments.length ? await this.#prepareChatInput(peer, chat, key, turn, content, attachments, signal, requestedScope, presentation, !hidden) : null;
    if (input) session.metadata = input.session.metadata;
    const normalized = new InboundMessage({ channel: 'websocket', chatId: chat, senderId: 'webui', content, media: input?.media.map(item => item.path) ?? [] }); await referenceNonImageAttachments(normalized);
    if (command.kind === 'model' && input) { const restored = gatewayCommandRequest(normalized.content); prepared = restored?.kind === 'model' ? await this.#modelCommands!.prepare(session.metadata, restored.args, locale) : this.#helpCommands!.invalid('/model', true, locale); }
    if (command.kind === 'pairing') { const restored = gatewayCommandRequest(normalized.content); prepared = restored?.kind === 'pairing' ? await this.#pairingCommands!.prepare(restored.args, locale, signal) : this.#helpCommands!.invalid('/pairing', true, locale); }
    if (this.#connections.has(peer)) this.attach(peer, chat);
    const display = await commitCommandDisplay(this.#state, session, prepared!, content, turn, signal, { recordExchange: !hidden, sessionMentions: mentions, inputRecorded: input !== null, canonicalContent: normalized.content, canonicalMedia: normalized.media }); this.#draftScopes.delete(chat);
    if (signal.aborted || this.#closed) return;
    if (!existing) { if (hidden) this.#broadcast(chat, { event: 'session_updated', scope: 'metadata' }); else this.#sessionUpdated(chat, 'metadata'); }
    peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: false, ...(input?.mediaUrls.length ? { media_urls: input.mediaUrls } : {}) });
    if (!hidden) this.#broadcast(chat, { event: 'user_message', text: content, input_id: `user:${turn}`, turn_id: turn, starts_turn: false, ...(mentions.length ? { session_mentions: mentions } : {}), ...(input?.mediaUrls.length ? { media_urls: input.mediaUrls } : {}) }, peer);
    this.#broadcast(chat, display.reply); this.#broadcast(chat, display.end); if (hidden) this.#broadcast(chat, { event: 'session_updated', scope: 'metadata' }); else this.#sessionUpdated(chat, 'thread');
    if (command.kind === 'dream' && command.name === '/dream') this.#startDream(chat, key, session.generation, locale);
  }
  #startDream(chat: string, key: string, generation: string, locale?: string): void {
    const id = 'command-result:' + randomUUID(), controller = new AbortController();
    this.#dreamNotifications.set(id, { chat, controller });
    const task = (async () => {
      const start = performance.now();
      const outcome = await this.#dream!.run('manual', controller.signal).catch(() => ({ hadInput: true, changed: false, incomplete: 'Dream could not complete its private memory transaction.' }));
      if (this.#closed || controller.signal.aborted) return;
      const reply = { text: dreamCompletion(outcome, locale, ((performance.now() - start) / 1000).toFixed(1)), side_channel: true };
      await this.#state.appendHistory(key, [new HistoryFact('answer', reply, { turnId: id, phase: 'answer', sequence: 1, createdAtMs: Date.now() })], generation, { signal: controller.signal });
      if (this.#closed || controller.signal.aborted) return;
      this.#broadcast(chat, { event: 'message', turn_id: id, turn_phase: 'answer', turn_seq: 1, ...reply });
      this.#sessionUpdated(chat, 'thread');
    })();
    this.#operations.add(task);
    void task.finally(() => { this.#operations.delete(task); this.#dreamNotifications.delete(id); }).catch(() => {});
  }
  async #prepareChatInput(peer: ChatPeer, chat: string, key: string, turn: string, content: string, attachments: readonly ChatAttachment[], signal: AbortSignal, requestedScope: WorkspaceScope | null | undefined, presentation: ChatPresentation, recordInput = true): Promise<PreparedChatInput> {
    const { authenticatedWebui } = presentation;
    if (signal.aborted) throw new GatewayReadError(409, 'chat turn cancelled before admission');
    const header = await this.#state.readHeader(key), staged = this.#draftScopes.get(chat);
    if (header && (!header.policy.persist || header.metadata.session_type !== undefined && header.metadata.session_type !== 'conversation' || header.metadata._webui_preset_draft && !authenticatedWebui)) throw new GatewayReadError(404, 'session not found');
    const selected = await this.#workspaceScope(header ? header.metadata.workspace_scope : requestedScope?.metadata() ?? staged, authenticatedWebui);
    if (requestedScope && selected && requestedScope.projectPath !== selected.projectPath) throw new GatewayWorkspaceError(409, 'project_locked');
    if (selected && selected.projectPath !== this.#workspaceDefaults?.defaultWorkspace && Object.keys(presentation.toolMentions ?? {}).length) {
      throw new GatewayReadError(403, 'CLI and MCP extensions require the selected profile workspace');
    }
    const mentions = presentation.sessionMentions === null ? [] : await this.#sessionAccess!.normalizeMentions(presentation.sessionMentions, key, signal);
    const locals: StagedAttachment[] = [];
    for (const item of attachments) if (item.path !== undefined) {
      if (!selected || !this.#localAttachments) throw new GatewayReadError(503, 'attachment workspace owner unavailable');
      locals.push(await this.#localAttachments.inspect(peer, null, item.path, async readSignal => { signal.throwIfAborted(); readSignal.throwIfAborted(); return { scope: selected, generation: header?.generation ?? null }; }));
    }
    const uploadedReferences = attachments.flatMap(item => item.reference === undefined ? [] : [item.reference]);
    const stagedMedia = uploadedReferences.length ? await this.#media!.validateUploaded(this.#uploads!, peer, uploadedReferences) : [];
    validateGatewayAttachmentBatch([...locals, ...stagedMedia]);
    const localPaths = locals.map(item => item.path);
    const ordered = (uploaded: readonly StagedAttachment[]): readonly StagedAttachment[] => { let local = 0, remote = 0; return attachments.map(item => item.path !== undefined ? locals[local++] : uploaded[remote++]); };
    if (new Set(ordered(stagedMedia).map(item => item.path)).size !== attachments.length) throw new GatewayReadError(400, 'Duplicate attachment reference');
    if (this.#closed) throw new GatewayReadError(503, 'gateway chat is closing');
    if (signal.aborted) throw new GatewayReadError(409, 'chat turn cancelled before admission');
    const session = await this.#state.get(key);
    if (!session.policy.persist || session.metadata.session_type !== undefined && session.metadata.session_type !== 'conversation' || session.metadata._webui_preset_draft && !authenticatedWebui) throw new GatewayReadError(404, 'session not found');
    delete session.metadata._webui_preset_draft;
    const scope = await this.#workspaceScope(session.metadata.workspace_scope ?? selected?.metadata() ?? staged, authenticatedWebui); if (scope) session.metadata.workspace_scope = scope.metadata();
    const duplicate = await this.#state.snapshot(snapshot => snapshot.all("SELECT 1 FROM history_entries WHERE session_key=? AND (json_extract(record,'$.turn_id')=? OR json_extract(record,'$.content.input_id')=?) LIMIT 1", [key, turn, `user:${turn}`]));
    if (duplicate.length) throw new GatewayReadError(409, 'turn_id was already accepted; recover committed history before submitting again');
    if (signal.aborted) throw new GatewayReadError(409, 'chat turn cancelled before admission');
    if (this.#connections.has(peer)) this.attach(peer, chat);
    await this.#state.prepareInput(session); this.#draftScopes.delete(chat);
    if (signal.aborted) throw new GatewayReadError(409, 'chat turn cancelled before admission');
    const input = (media: readonly StagedAttachment[]) => [new HistoryFact('input', { text: content, input_id: `user:${turn}`, ...presentation.toolMentions, ...(mentions.length ? { session_mentions: mentions } : {}), ...(media.length ? { media_paths: media.map(item => item.path) } : {}), ...(localPaths.length ? { _local_media: localPaths } : {}) }, { turnId: turn, phase: 'user', sequence: 1, createdAtMs: Date.now() })];
    let media: readonly StagedAttachment[] = [];
    if (uploadedReferences.length) media = ordered(await this.#media!.adopt(this.#uploads!, peer, uploadedReferences, key, session.generation, uploaded => recordInput ? input(ordered(uploaded)) : []));
    else { media = locals; if (recordInput) await this.#state.appendHistory(key, input(media), session.generation); }
    session.metadata = await this.#state.readMetadata(key) ?? session.metadata;
    const mediaUrls = media.length ? await this.#media!.descriptors(key, session.generation, await this.#state.readMetadata(key) ?? {}, media.map(item => item.path), localPaths) : [];
    for (let index = 0; index < mediaUrls.length; index++) if (attachments[index].name) mediaUrls[index].name = attachments[index].name!;
    return { session, media, mentions, mediaUrls, localPaths };
  }
  async #execute(peer: ChatPeer, client: string, chat: string, key: string, turn: string, content: string, attachments: readonly ChatAttachment[], signal: AbortSignal, requestedScope: WorkspaceScope | null | undefined, presentation: ChatPresentation): Promise<void> {
    const { session, media, mentions, mediaUrls, localPaths } = await this.#prepareChatInput(peer, chat, key, turn, content, attachments, signal, requestedScope, presentation);
    peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: true, ...(mediaUrls.length ? { media_urls: mediaUrls } : {}) });
    this.#broadcast(chat, { event: 'user_message', text: content, turn_id: turn, input_id: `user:${turn}`, starts_turn: true, ...presentation.toolMentions, ...(mentions.length ? { session_mentions: mentions } : {}), ...(mediaUrls.length ? { media_urls: mediaUrls } : {}) }, peer);
    const stream: StreamTurn = { turn, generation: session.generation, sequence: 1, answer: '', reasoning: '', answerStart: null, reasoningStart: null, ended: false, segment: 0, sources: new GatewayResponseSources(), inputIds: [`user:${turn}`] };
    this.#streams.set(chat, stream);
    let answer = '', outcome = 'completed';
    const unsubscribe = this.#bus.on('turn_completed', event => { if (event.context.sessionKey === key && event.context.metadata.webui_turn_id === turn) outcome = event.outcome ?? 'completed'; });
    try {
      if (this.#closed || signal.aborted) { const error = new Error('gateway turn cancelled'); error.name = 'AbortError'; throw error; }
      const result = await this.#loop.processMessage(new InboundMessage({ sessionKeyOverride: key, sessionGeneration: session.generation, requireExistingSession: true, channel: 'websocket', chatId: chat, senderId: client, content, media: media.map(item => item.path), metadata: { webui_turn_id: turn, ...presentation.toolMentions, ...(localPaths.length ? { local_media_paths: [...localPaths] } : {}), ...(presentation.quotedContext || presentation.automationIntent ? { _runtime_context_blocks: [...presentation.quotedContext ? [presentation.quotedContext] : [], ...presentation.automationIntent ? [automationCreationContext()] : []] } : {}), ...(mentions.length ? { session_mentions: mentions } : {}), ...(object(session.metadata.workspace_scope) ? { workspace_scope: session.metadata.workspace_scope } : {}) } }), { signal, enableStreaming: this.#streaming, publishCompletion: true, allowInjection: false });
      answer = result?.content ?? '';
    } catch (error) { outcome = error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'failed'; } finally { unsubscribe(); }
    await this.#finishStream(chat, key, turn, session.generation, stream, answer, outcome);
  }
  async notifySubagent(owner: SubagentOwner, status: SubagentStatus): Promise<void> {
    const chat = owner.key.slice(10);
    if (!websocketSessionKey(owner.key) || this.#closed || this.#controls.has(chat)) return;
    if (automationSessionGeneration(await this.#state.readHeader(owner.key)) !== owner.generation || this.#closed || this.#controls.has(chat)) return;
    this.#broadcast(chat, { event: 'subagent_task', task: status });
  }

  async deliverSubagent(owner: SubagentOwner, status: SubagentStatus, signal: AbortSignal, confirmedSummary = false): Promise<boolean> {
    if (!websocketSessionKey(owner.key)) return !confirmedSummary;
    const chat = owner.key.slice(10);
    const stateText = status.state === 'done' ? 'completed successfully' : status.state === 'cancelled' ? 'was cancelled'
      : status.state === 'incomplete' ? 'stopped before completing the task' : 'failed';
    const report = subagentAnnouncement({ label: status.label, status_text: stateText, task: status.task_description,
      result: status.result ?? '', stop_reason: status.stop_reason, error: status.error, partial_result: status.partial }) +
      (Object.keys(status.receipts).length ? '\nMessage receipts: ' + JSON.stringify(status.receipts) : '');
    const savedReport = (session: SessionRecord) => session.messages.find(row => subagentReportId(row) === status.task_id);
    const accepted = (session: SessionRecord) => {
      const saved = savedReport(session);
      if (saved) return saved._subagent_summary_phase === undefined;
      const checkpoint = session.metadata.runtime_checkpoint;
      return object(checkpoint) && runtimeCheckpointIsWellFormed(checkpoint) && Array.isArray(checkpoint.preceding_messages) &&
        checkpoint.preceding_messages.some(row => object(row) && subagentReportId(row) === status.task_id);
    };
    for (;;) {
      signal.throwIfAborted();
      if (this.#closed || this.#controls.has(chat)) return false;
      const parent = await this.#state.read(owner.key, signal);
      if (this.#closed || this.#controls.has(chat)) return false;
      if (!parent || automationSessionGeneration(parent) !== owner.generation || accepted(parent)) return !confirmedSummary;
      const phase = savedReport(parent)?._subagent_summary_phase;
      if (confirmedSummary ? phase !== 'dispatching' : phase === 'dispatching') return false;
      const active = this.#active.get(chat);
      if (active) {
        if (confirmedSummary) return false;
        if (!phase && await this.#loop.offerSubagentResult(owner.key, owner.generation, status.task_id, report, signal)) return true;
        await this.#waitForPreceding(active, signal);
        continue;
      }
      if (this.#inputs.has(chat) || this.#compacts.has(chat) || parent.metadata.pending_user_turn || parent.metadata.runtime_checkpoint) {
        if (confirmedSummary) return false;
        await delay(50, undefined, { signal });
        continue;
      }
      const id = 'subagent:' + status.task_id + (phase ? ':' + randomUUID() : '');
      await this.#runBoundTurn(chat, id, signal, async childSignal => {
        const session = await this.#state.read(owner.key, childSignal);
        if (this.#closed || this.#controls.has(chat) || !session || automationSessionGeneration(session) !== owner.generation || accepted(session)) return;
        const stream: StreamTurn = { turn: id, generation: owner.generation, sequence: 0, answer: '', reasoning: '',
          answerStart: null, reasoningStart: null, ended: false, segment: 0, sources: new GatewayResponseSources(), inputIds: [] };
        this.#streams.set(chat, stream);
        let outcome = 'failed', answer = '';
        const detach = this.#bus.on('turn_completed', event => {
          if (event.context.sessionKey === owner.key && event.context.metadata.webui_turn_id === id) outcome = event.outcome ?? 'failed';
        });
        try {
          const result = await this.#loop.processMessage(new InboundMessage({ channel: 'websocket', chatId: chat,
            senderId: 'subagent', inputRole: 'system', content: report, sessionKeyOverride: owner.key,
            sessionGeneration: owner.generation, requireExistingSession: true, metadata: { webui_turn_id: id },
          }), { signal: childSignal, enableStreaming: this.#streaming, publishCompletion: true, publishAcceptance: false,
            subagentResultId: status.task_id, confirmedSubagentSummary: confirmedSummary });
          answer = result?.content ?? '';
        } catch { if (childSignal.aborted) outcome = 'cancelled'; }
        finally { detach(); }
        await this.#finishStream(chat, owner.key, id, owner.generation, stream, answer, outcome);
      });
      const current = await this.#state.read(owner.key, signal);
      return !current || automationSessionGeneration(current) !== owner.generation ? !confirmedSummary : accepted(current);
    }
  }

  async submitAutomation(turn: AutomationTurn, parentSignal: AbortSignal): Promise<string> {
    const key = turn.key;
    if (!websocketSessionKey(key) || !turn.generation) throw new GatewayReadError(404, 'bound session is unavailable');
    const chat = key.slice(10);
    const busy = () => this.#active.has(chat) || this.#inputs.has(chat) || this.#controls.has(chat) || this.#compacts.has(chat);
    for (;;) {
      parentSignal.throwIfAborted();
      if (this.#closed) throw new AgentLoopCancellation('Gateway shutdown', false);
      if (busy()) {
        const preceding = this.#active.get(chat);
        if (preceding) await this.#waitForPreceding(preceding, parentSignal);
        else await delay(25, undefined, { signal: parentSignal });
        continue;
      }
      const header = await this.#state.readHeader(key, parentSignal);
      if (automationSessionGeneration(header) !== turn.generation) throw new GatewayReadError(404, 'bound session is unavailable');
      if (header?.metadata.pending_user_turn || header?.metadata.runtime_checkpoint) {
        await delay(100, undefined, { signal: parentSignal });
        continue;
      }
      if (!busy()) break;
    }
    return this.#runBoundTurn(chat, turn.id, parentSignal, signal => this.#executeAutomation(chat, turn, signal));
  }

  async #runBoundTurn<T>(chat: string, id: string, parentSignal: AbortSignal, execute: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController(), signal = AbortSignal.any([parentSignal, controller.signal]);
    const task = execute(signal);
    const publicTask = task.then(() => {});
    this.#turnControllers.set(chat, controller);
    this.#activeTurns.set(chat, id);
    this.#active.set(chat, publicTask);
    void publicTask.catch(() => {});
    try { return await task; }
    finally {
      if (this.#active.get(chat) === publicTask) this.#active.delete(chat);
      if (this.#turnControllers.get(chat) === controller) {
        this.#turnControllers.delete(chat);
        this.#activeTurns.delete(chat);
      }
    }
  }

  async #executeAutomation(chat: string, turn: AutomationTurn, signal: AbortSignal): Promise<string> {
    const { key } = turn, header = await this.#state.readHeader(key);
    if (!header || automationSessionGeneration(header) !== turn.generation) throw new GatewayReadError(404, 'bound session is unavailable');
    if (header.metadata.pending_user_turn || header.metadata.runtime_checkpoint) throw new GatewayReadError(409, 'bound session has unfinished input');
    signal.throwIfAborted();
    await turn.beforeSubmit?.(signal);
    signal.throwIfAborted();
    const id = turn.id, source: ConfigObject = { kind: turn.kind, label: turn.label };
    const inputId = `user:${id}`;
    const stream: StreamTurn = { turn: id, generation: header.generation, sequence: 1, answer: '', reasoning: '',
      answerStart: null, reasoningStart: null, ended: false, segment: 0, sources: new GatewayResponseSources(), inputIds: [inputId], source };
    await this.#state.appendHistory(key, [new HistoryFact('input', { text: turn.history, input_id: inputId },
      { turnId: id, phase: 'user', sequence: 1, createdAtMs: Date.now() })], header.generation);
    this.#broadcast(chat, { event: 'user_message', text: turn.history, input_id: inputId, turn_id: id, starts_turn: true });
    this.#streams.set(chat, stream);
    let outcome = 'failed', answer = '', failure: unknown;
    const detach = this.#bus.on('turn_completed', event => {
      if (event.context.sessionKey === key && event.context.metadata.webui_turn_id === id) outcome = event.outcome ?? 'failed';
    });
    try {
      signal.throwIfAborted();
      const result = await this.#loop.processMessage(new InboundMessage({
        channel: 'websocket', chatId: chat, senderId: turn.kind, content: turn.prompt, sessionKeyOverride: key,
        sessionGeneration: header.generation, requireExistingSession: true,
        metadata: { webui_turn_id: id, _automation_turn: turn.kind },
      }), { signal, enableStreaming: this.#streaming, publishCompletion: true, publishAcceptance: false, automationHistory: turn.history });
      if (result) {
        answer = result.content;
        const reason = result.metadata._automation_stop_reason;
        if (reason === 'empty_final_response' || reason === 'max_iterations') failure = new AutomationTurnFailure(reason);
      }
    } catch (error) {
      failure = error;
      outcome = signal.aborted ? 'cancelled' : 'failed';
    } finally { detach(); }
    await this.#finishStream(chat, key, id, header.generation, stream, answer, outcome);
    if (outcome !== 'completed') throw failure ?? new Error('Automation turn did not complete');
    return answer;
  }

  async #finishStream(chat: string, key: string, turn: string, generation: string, stream: StreamTurn, answer: string, outcome: string): Promise<void> {
    try {
      await this.#flush();
      if (stream.error) throw stream.error;
      if (this.#streaming) {
        await this.#endReasoning(chat, stream);
        if (stream.answerStart !== null) { await this.#fact(chat, stream, 'answer_segment', { event: 'stream_end', text: stream.answer, text_from_seq: stream.answerStart }); stream.ended = true; }
      }
      const facts = stream.ended ? [] : [new HistoryFact('answer', { text: answer, response_input_ids: [...stream.inputIds], ...stream.sources.final(answer), ...(stream.source ? { source: stream.source } : {}) }, { turnId: turn, phase: 'answer', sequence: ++stream.sequence, createdAtMs: Date.now() })];
      const goal = goalState(await this.#state.readMetadata(key));
      facts.push(new HistoryFact('completion', { outcome, goal_state: goal }, { turnId: turn, phase: 'complete', sequence: ++stream.sequence, createdAtMs: Date.now() }));
      await this.#state.appendHistory(key, facts, generation);
      if (!stream.ended) this.#broadcast(chat, { event: 'message', text: answer, turn_id: turn, response_input_ids: [...stream.inputIds], ...stream.sources.final(answer), ...(stream.source ? { source: stream.source } : {}) });
      this.#broadcast(chat, { event: 'turn_end', outcome, goal_state: goal, turn_id: turn, turn_seq: stream.sequence, turn_phase: 'complete' }); this.#sessionUpdated(chat, 'thread');
    } finally { this.#streams.delete(chat); if (this.#running.get(chat)?.turn === turn) this.#running.delete(chat); }
  }
  /** Internal mutation composition only; no public WebUI admission is enabled. */
  async deleteSession(key: string, beforeDelete?: () => Promise<ConfigObject | void>): Promise<ConfigObject> {
    if (!websocketSessionKey(key)) throw new GatewayReadError(404, 'session not found');
    if (this.#closed) throw new GatewayReadError(503, 'gateway chat is closing');
    const chat = key.slice('websocket:'.length);
    if (this.#controls.has(chat)) throw new GatewayReadError(409, 'session control is active');
    const release = this.#bus.admission.activity(); this.#controls.add(chat);
    try {
      const initial = await this.#state.readHeader(key);
      if (initial && (!initial.policy.persist || initial.metadata.session_type !== undefined && initial.metadata.session_type !== 'conversation' || initial.metadata._webui_preset_draft)) throw new GatewayReadError(404, 'session not found');
      const blocked = await beforeDelete?.(); if (blocked) return blocked;
      const compacts = [...this.#cancelCompacts(chat, new AgentLoopCancellation('Session deleted', false)), ...this.#cancelInputs(chat, new AgentLoopCancellation('Session deleted', false))];
      this.#turnControllers.get(chat)?.abort(new AgentLoopCancellation('Session deleted', false));
      const queries = [...this.#priority.values()].filter(query => query.chat === chat); for (const query of queries) query.controller.abort(new AgentLoopCancellation('Session deleted', false)); await Promise.allSettled(queries.map(query => query.task));
      const header = await this.#state.readHeader(key);
      if (!header) { this.#draftScopes.delete(chat); if (this.#media) await this.#media.revokeSession(key); else await this.#localAttachments?.revokeSession(key); return { deleted: false }; }
      if (!header.policy.persist || header.metadata.session_type !== undefined && header.metadata.session_type !== 'conversation' || header.metadata._webui_preset_draft) throw new GatewayReadError(404, 'session not found');
      await this.#loop.stopSession(key, { expectedGeneration: header.generation }); await this.#subagents?.cancelParent(key);
      await Promise.allSettled([this.#active.get(chat), ...compacts]);
      const deleted = await this.#state.delete(key, { expectedGeneration: header.generation }); if (this.#media) await this.#media.revokeSession(key); else await this.#localAttachments?.revokeSession(key); this.#draftScopes.delete(chat); return { deleted };
    } finally { this.#controls.delete(chat); release(); }
  }
  async close(): Promise<void> { this.#closed = true; for (const task of this.#dreamNotifications.values()) task.controller.abort(); for (const chat of this.#inputs.keys()) this.#cancelInputs(chat, new AgentLoopCancellation('Gateway shutdown', false)); for (const chat of this.#compacts.keys()) this.#cancelCompacts(chat, new AgentLoopCancellation('Gateway shutdown', false)); for (const controller of this.#resetControllers.values()) controller.abort(new AgentLoopCancellation('Gateway shutdown', false)); for (const query of this.#priority.values()) query.controller.abort(new AgentLoopCancellation('Gateway shutdown', false)); for (const controller of this.#turnControllers.values()) controller.abort(new AgentLoopCancellation('Gateway shutdown', false)); await Promise.allSettled([...this.#active.keys()].map(chat => this.#loop.stopSession(`websocket:${chat}`))); await Promise.allSettled([...this.#operations]); this.#detachModelEvents(); this.#controller.abort(); await this.#pump; this.#connections.clear(); this.#subscribers.clear(); this.#draftScopes.clear(); this.#detachPendingWork(); }
}
