import { messageToolMentions, rejectDeferredMessage } from './message-capabilities.ts';
import { referenceNonImageAttachments } from '../agent/media.ts';
import type { GatewayCliAppsRuntime } from './cli-apps-runtime.ts';
import type { GatewayMcpRuntime } from './mcp-runtime.ts';
import type { SessionRecord } from '../session/records.ts';
import { GatewayHelpCommands } from './help-command.ts';
import { parseGatewayMessageAttachments } from './attachments.ts';
import type { GatewayMessageAttachment, GatewayAttachments, StagedAttachment } from './attachments.ts';
import type { GatewayLocalAttachments } from './local-attachments.ts';
import { validateGatewayAttachmentBatch } from './media.ts';
import type { GatewayMedia } from './media.ts';
import type { GatewayRunningTurn } from './lifecycle-events.ts';
import { gatewayCommandRequest } from './help-command.ts';
import type { GatewayCommandRequest } from './help-command.ts';
import { webuiQuoteRuntimeContext } from '../session/quote.ts';
import { randomUUID } from 'node:crypto';
import { AgentLoopCancellation } from '../agent/loop.ts';
import type { AgentLoop, AgentRuntime } from '../agent/loop.ts';
import { InboundMessage } from '../bus/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { ChatPeer } from './chat.ts';
import type { OutboundMessage, MessageBus } from '../bus/index.ts';
import type { WorkspaceScope } from '../security/workspace.ts';
import type { SessionState } from '../session/state.ts';
import { newSession } from '../session/records.ts';
import { buildWorkspaceScope, defaultWorkspaceScope, validateWorkspaceScopePayload, WorkspaceScopeError } from '../security/workspace.ts';
import { TemporaryDisplayStream } from './temporary-stream.ts';
import { RuntimeMaintenanceError } from '../bus/admission.ts';
import { GatewayReadError } from './reads.ts';
import type { GatewayModelCommands } from './model-command.ts';
import type { GatewaySessionAccess } from './session-access.ts';
import { commitCommandDisplay } from './command-display.ts';
type TemporaryMessageOptions = { toolMentions?: ConfigObject; controller?: AbortController; attachments?: readonly GatewayMessageAttachment[]; turnId?: string; onAccepted?: (media: ConfigObject[]) => void; publishCompletion?: boolean; streaming?: boolean; locale?: string; sessionMentions?: unknown; quotedContext?: ReturnType<typeof webuiQuoteRuntimeContext> };
const disabledTools = ['create_goal', 'update_goal', 'subagent', 'cron'];
/** Internal WebUI-only owner. The incomplete listener deliberately does not expose it. */
export class GatewayTemporaryChats {
  readonly #mcpRuntime?: GatewayMcpRuntime;
  readonly #cliRuntime?: GatewayCliAppsRuntime;
  readonly #subagents: boolean;
  readonly #helpCommands: GatewayHelpCommands; readonly #uploads?: GatewayAttachments; readonly #media?: GatewayMedia; readonly #localAttachments?: GatewayLocalAttachments;
  readonly #sessionAccess?: Pick<GatewaySessionAccess, 'normalizeMentions'>; readonly #modelCommands?: Pick<GatewayModelCommands, 'prepare'>;
  readonly #bus?: MessageBus<AgentRuntime>; readonly #creates = new Map<Promise<string>, object>(); #closed = false;
  readonly #detachPendingWork?: () => void; readonly #loop: AgentLoop; readonly #state: SessionState; readonly #workspace: string;
  readonly #generations = new Map<string, string>(); readonly #owners = new Map<string, object>(); readonly #known = new Set<string>();
  readonly #retired = new WeakSet<object>(); readonly #active = new Set<string>(); readonly #receipts = new Set<string>();
  readonly #streams = new Map<string, TemporaryDisplayStream>(); readonly #unsubscribeOutbound?: () => void;
  readonly #followups = new Map<string, Set<string>>(); readonly #primaryTurns = new Map<string, string>(); readonly #displayTails = new Map<string, Promise<void>>(); readonly #admissionTails = new Map<string, Promise<void>>();
  readonly #running = new Map<string, GatewayRunningTurn>();
  readonly #controllers = new Map<string, Set<AbortController>>();
  readonly #disposals = new Set<Promise<void>>();
  readonly #pending = new Map<string, Set<Promise<unknown>>>();
  constructor(loop: AgentLoop, state: SessionState, workspace: string, bus?: MessageBus<AgentRuntime>, options: { cliRuntime?: GatewayCliAppsRuntime; mcpRuntime?: GatewayMcpRuntime; subagents?: boolean; helpCommands?: GatewayHelpCommands; uploads?: GatewayAttachments; media?: GatewayMedia; localAttachments?: GatewayLocalAttachments; modelCommands?: Pick<GatewayModelCommands, 'prepare'>; sessionAccess?: Pick<GatewaySessionAccess, 'normalizeMentions'> } = {}) { this.#mcpRuntime = options.mcpRuntime; this.#cliRuntime = options.cliRuntime; this.#subagents = options.subagents === true; this.#helpCommands = options.helpCommands ?? new GatewayHelpCommands(); this.#uploads = options.uploads; this.#media = options.media; this.#localAttachments = options.localAttachments; this.#modelCommands = options.modelCommands; this.#sessionAccess = options.sessionAccess; this.#bus = bus; this.#detachPendingWork = bus?.admission.registerPendingWork(() => this.#creates.size > 0 || this.#pending.size > 0 || this.#displayTails.size > 0 || this.#disposals.size > 0); this.#loop = loop; this.#state = state; this.#workspace = workspace; this.#unsubscribeOutbound = bus?.subscribeOutbound(message => { const event = message.event, turn = message.metadata.webui_turn_id; if (this.#owners.has(message.chatId) && typeof turn === 'string' && event?.kind === 'goal_status') { if (event.status === 'running' && event.startedAt != null) this.#running.set(message.chatId, { turn, startedAt: event.startedAt, generation: this.#generations.get(message.chatId)! }); else if (event.status === 'idle' && this.#primaryTurns.get(message.chatId) !== turn && this.#running.get(message.chatId)?.turn === turn) this.#running.delete(message.chatId); } this.#streams.get(message.chatId)?.deliver(message); }); }
  #checkAdmission(): void { try { this.#bus?.admission.check(); } catch (error) { if (error instanceof RuntimeMaintenanceError) throw new GatewayReadError(503, error.message); throw error; } }
  create(owner: object, trustedWebui: boolean): Promise<string> { const task = this.#create(owner, trustedWebui); this.#creates.set(task, owner); void task.finally(() => this.#creates.delete(task)).catch(() => {}); return task; }
  async #create(owner: object, trustedWebui: boolean): Promise<string> {
    if (this.#closed || this.#retired.has(owner)) throw new GatewayReadError(404, 'temporary_chat_unavailable');
    if (!trustedWebui) throw new GatewayReadError(403, 'access_denied');
    this.#checkAdmission();
    const chat = randomUUID(), session = newSession(`websocket:${chat}`);
    session.metadata.workspace_scope = (await buildWorkspaceScope(this.#workspace, 'restricted', { sourceChannel: 'websocket' })).metadata();
    await this.#state.registerTransient(session, { persist: false, logContent: false, disabledTools: this.#subagents ? disabledTools.filter(name => name !== 'subagent') : disabledTools });
    if (this.#closed || this.#retired.has(owner)) { await this.#state.discard(session.key); throw new GatewayReadError(404, 'temporary_chat_unavailable'); }
    this.#owners.set(chat, owner); this.#generations.set(chat, session.generation); this.#known.add(chat); this.#media?.registerPrivate(session.key, session.generation, () => this.authorize(owner, chat)); return chat;
  }
  isTemporary(chat: string): boolean { return this.#known.has(chat); }
  authorize(owner: object, chat: string): void { if (this.#closed || this.#retired.has(owner) || this.#owners.get(chat) !== owner) throw new GatewayReadError(404, 'temporary_chat_unavailable'); }
  async scope(owner: object, chat: string, signal?: AbortSignal): Promise<WorkspaceScope> {
    this.authorize(owner, chat); const header = await this.#state.readHeader(`websocket:${chat}`, signal); this.authorize(owner, chat);
    if (!header || header.policy.persist) throw new GatewayReadError(404, 'temporary_chat_unavailable');
    const scope = await defaultWorkspaceScope(this.#workspace, true, { environment: {} }); this.authorize(owner, chat); return scope;
  }
  runningTurn(key: string, generation: string): GatewayRunningTurn | null {
    const chat = key.slice('websocket:'.length), owner = this.#owners.get(chat), running = this.#running.get(chat);
    return !this.#closed && owner && !this.#retired.has(owner) && running?.generation === generation ? { ...running } : null;
  }
  validateAttach(chat: string): void { if (this.#known.has(chat)) throw new GatewayReadError(404, 'temporary_chat_unavailable'); }
  message(owner: object, chat: string, content: string, options: TemporaryMessageOptions = {}): Promise<OutboundMessage<AgentRuntime> | null> {
    this.authorize(owner, chat);
    if (!content.trim() && !options.attachments?.length || content.length > 256000) throw new GatewayReadError(400, 'invalid message content');
    this.#checkAdmission();
    if (content.trim() === '/stop') { for (const controller of this.#controllers.get(chat) ?? []) controller.abort(new AgentLoopCancellation('Temporary session stopped', false)); return this.#loop.stopSession(`websocket:${chat}`).then(() => null); }
    if (content.trimStart().startsWith('/')) throw new GatewayReadError(501, 'temporary_chat_command_rejected');
    if (options.sessionMentions !== undefined && !this.#sessionAccess) throw new GatewayReadError(501, 'temporary session reference owner is not implemented');
    const controller = options.controller ?? new AbortController(), controllers = this.#controllers.get(chat) ?? new Set<AbortController>(); controllers.add(controller); this.#controllers.set(chat, controllers);
    const preceding = this.#admissionTails.get(chat); let admitted!: () => void; const ready = new Promise<void>(resolve => { admitted = resolve; }); this.#admissionTails.set(chat, ready);
    const task = this.#message(owner, chat, content, options, controller.signal, preceding, admitted), pending = this.#pending.get(chat) ?? new Set<Promise<unknown>>(); pending.add(task); this.#pending.set(chat, pending);
    void task.finally(() => { admitted(); if (this.#admissionTails.get(chat) === ready) this.#admissionTails.delete(chat); controllers.delete(controller); if (!controllers.size) this.#controllers.delete(chat); pending.delete(task); if (!pending.size) this.#pending.delete(chat); }).catch(() => {}); return task;
  }
  async #message(owner: object, chat: string, content: string, options: TemporaryMessageOptions, signal: AbortSignal, preceding: Promise<void> | undefined, admitted: () => void): Promise<OutboundMessage<AgentRuntime> | null> {
    signal.throwIfAborted();
    if (preceding) await new Promise<void>((resolve, reject) => { const abort = () => reject(signal.reason); signal.addEventListener('abort', abort, { once: true }); void preceding.then(() => { signal.removeEventListener('abort', abort); if (signal.aborted) reject(signal.reason); else resolve(); }); });
    signal.throwIfAborted();
    const session = await this.#state.read(`websocket:${chat}`); this.authorize(owner, chat);
    if (!session || session.policy.persist) throw new GatewayReadError(404, 'temporary_chat_unavailable');
    if (signal.aborted) throw new GatewayReadError(409, 'temporary turn cancelled before admission');
    const mentions = options.sessionMentions == null ? [] : await this.#sessionAccess!.normalizeMentions(options.sessionMentions, session.key, signal); this.authorize(owner, chat); signal.throwIfAborted();
    const { media, localPaths, mediaURLs } = await this.#prepareMedia(owner, chat, session, options.attachments ?? [], signal);
    return this.#loop.processMessage(new InboundMessage({ sessionKeyOverride: session.key, sessionGeneration: session.generation, requireExistingSession: true, channel: 'websocket', chatId: chat, senderId: 'webui', content, media: media.map(item => item.path), metadata: { ...options.toolMentions, ...(localPaths.length ? { local_media_paths: localPaths } : {}), workspace_scope: session.metadata.workspace_scope, ...(options.quotedContext ? { _runtime_context_blocks: [options.quotedContext] } : {}), ...(mentions.length ? { session_mentions: mentions } : {}), ...(options.locale ? { locale: options.locale } : {}), ...(options.turnId ? { webui_turn_id: options.turnId } : {}) } }), { signal, allowInjection: !this.#cliRuntime && !this.#mcpRuntime, enableStreaming: options.streaming === true, publishCompletion: options.publishCompletion === true, onInputAdmitted: () => { this.authorize(owner, chat); signal.throwIfAborted(); options.onAccepted?.(mediaURLs); admitted(); } });
  }
  async #prepareMedia(owner: object, chat: string, session: SessionRecord, attachments: readonly GatewayMessageAttachment[], signal: AbortSignal) {
    const locals: StagedAttachment[] = [];
    if (attachments.length && (!this.#uploads || !this.#media)) throw new GatewayReadError(501, 'temporary media owner unavailable');
    for (const item of attachments) if (item.path !== undefined) {
      if (!this.#localAttachments) throw new GatewayReadError(501, 'temporary local attachment owner unavailable');
      locals.push(await this.#localAttachments.inspect(owner, null, item.path, async readSignal => { signal.throwIfAborted(); return { scope: await this.scope(owner, chat, readSignal), generation: session.generation }; }));
    }
    const references = attachments.flatMap(item => item.reference === undefined ? [] : [item.reference]), staged = references.length ? await this.#media!.validateUploaded(this.#uploads!, owner, references) : [];
    validateGatewayAttachmentBatch([...locals, ...staged]);
    const ordered = (uploaded: readonly StagedAttachment[]) => { let local = 0, remote = 0; return attachments.map(item => item.path !== undefined ? locals[local++] : uploaded[remote++]); };
    if (new Set(ordered(staged).map(item => item.path)).size !== attachments.length) throw new GatewayReadError(400, 'Duplicate attachment reference');
    this.authorize(owner, chat); signal.throwIfAborted();
    const media = ordered(references.length ? await this.#media!.adoptPrivate(this.#uploads!, owner, references, session.key, session.generation) : []), localPaths = locals.map(item => item.path);
    const mediaURLs = media.length ? await this.#media!.descriptors(session.key, session.generation, await this.#state.readMetadata(session.key) ?? {}, media.map(item => item.path), localPaths) : [];
    for (let index = 0; index < mediaURLs.length; index++) if (attachments[index].name) mediaURLs[index].name = attachments[index].name!;
    this.authorize(owner, chat); signal.throwIfAborted();
    session.metadata = await this.#state.readMetadata(session.key) ?? session.metadata;
    return { media, localPaths, mediaURLs };
  }
  /** Same-release envelope owner for internal WebUI acceptance; not a network auth bypass. */
  async dispatch(peer: ChatPeer, trustedWebui: boolean, envelope: ConfigObject): Promise<void> {
    const request = envelope.request_id;
    const correlation: ConfigObject = typeof request === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(request) ? { request_id: request } : {};
    try {
      if (!trustedWebui || this.#closed || this.#retired.has(peer)) throw new GatewayReadError(403, 'access_denied');
      if (!this.#bus) throw new GatewayReadError(501, 'temporary protocol bus composition is unavailable');
      if (envelope.type === 'new_temporary_chat') {
        if (request !== undefined && !correlation.request_id) throw new GatewayReadError(400, 'invalid chat request_id');
        if (Object.keys(envelope).some(name => !['type', 'request_id'].includes(name))) throw new GatewayReadError(501, 'temporary chat creation options are not implemented');
        const chat = await this.create(peer, true); peer.send({ event: 'attached', chat_id: chat, temporary: true, ...correlation }); return;
      }
      const chat = envelope.chat_id;
      if (typeof chat !== 'string' || !/^[A-Za-z0-9_:-]{1,64}$/.test(chat)) throw new GatewayReadError(400, 'invalid temporary chat_id');
      if (envelope.type === 'attach') { this.validateAttach(chat); throw new GatewayReadError(404, 'temporary_chat_unavailable'); }
      this.authorize(peer, chat);
      if (envelope.type === 'discard_temporary_chat') {
        if (Object.keys(envelope).some(name => !['type', 'chat_id'].includes(name))) throw new GatewayReadError(400, 'invalid discard request');
        await this.discard(peer, chat); return;
      }
      if (envelope.type !== 'message') throw new GatewayReadError(501, 'temporary chat action is not implemented');
      rejectDeferredMessage(envelope, false, Boolean(this.#mcpRuntime), Boolean(this.#cliRuntime));
      if (Object.keys(envelope).some(name => !['type', 'chat_id', 'content', 'turn_id', 'webui', 'locale', 'workspace_scope', 'session_mentions', 'quoted_context', 'media', 'mcp_presets', 'cli_apps'].includes(name))) throw new GatewayReadError(501, 'temporary message options are not implemented');
      if (envelope.locale !== undefined && (typeof envelope.locale !== 'string' || !envelope.locale || envelope.locale.length > 64)) throw new GatewayReadError(400, 'invalid command locale');
      if (envelope.workspace_scope !== undefined) {
        try { const defaults = { defaultWorkspace: this.#workspace, defaultRestrictToWorkspace: true, environment: {} }, expected = await defaultWorkspaceScope(this.#workspace, true, defaults), selected = await validateWorkspaceScopePayload(envelope.workspace_scope, defaults); if (selected.projectPath !== expected.projectPath || !selected.restrictToWorkspace) throw new GatewayReadError(501, 'temporary workspace selection is not implemented'); } catch (error) { if (error instanceof WorkspaceScopeError) throw new GatewayReadError(error.status, error.message); throw error; }
      }
      const attachments = parseGatewayMessageAttachments(envelope.media);
      const content = envelope.content, turn = envelope.turn_id ?? randomUUID();
      if (typeof content !== 'string' || !content.trim() && !attachments.length || content.length > 256000 || typeof turn !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(turn) || envelope.webui !== undefined && typeof envelope.webui !== 'boolean') throw new GatewayReadError(400, 'invalid temporary message');
      if (envelope.session_mentions !== undefined && (envelope.webui !== true || !this.#sessionAccess)) throw new GatewayReadError(envelope.webui === true ? 501 : 403, envelope.webui === true ? 'temporary session reference owner is not implemented' : 'session references require an authenticated WebUI presentation');
      if (envelope.quoted_context !== undefined && envelope.webui !== true) throw new GatewayReadError(403, 'quoted context requires an authenticated WebUI presentation');
      if (content.trim() === '/stop') {
        // A plain stop must revoke held preparation before the first storage await.
        if (!attachments.length) { await this.message(peer, chat, content); peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: false }); }
        else await this.#command(peer, chat, content, { kind: 'stop' }, turn, `${chat}\0${turn}`, typeof envelope.locale === 'string' ? envelope.locale : undefined, null, attachments);
        return;
      }
      const command = gatewayCommandRequest(content); if (command === null && content.trimStart().startsWith('/')) throw new GatewayReadError(501, 'temporary_chat_command_rejected'); if (command && command.kind !== 'model') throw new GatewayReadError(501, 'temporary_chat_command_rejected');
      const receipt = `${chat}\0${turn}`; if (this.#receipts.has(receipt) || this.#primaryTurns.get(chat) === turn || this.#followups.get(chat)?.has(turn)) throw new GatewayReadError(409, 'turn_id was already accepted');
      if (this.#receipts.size >= 4096) throw new GatewayReadError(503, 'temporary receipt capacity exceeded');
      const messageOptions: TemporaryMessageOptions = { toolMentions: messageToolMentions(envelope, envelope.webui === true, this.#mcpRuntime, this.#cliRuntime), attachments, turnId: turn, publishCompletion: true, streaming: true, quotedContext: webuiQuoteRuntimeContext(envelope.quoted_context), ...(envelope.session_mentions === undefined ? {} : { sessionMentions: structuredClone(envelope.session_mentions) }), ...(typeof envelope.locale === 'string' ? { locale: envelope.locale } : {}) };
      if (this.#active.has(chat) || this.#followups.has(chat)) { if (command !== null || !this.#primaryTurns.has(chat) && !this.#followups.has(chat)) throw new GatewayReadError(409, 'chat already has an active turn'); await this.#followup(peer, chat, content, turn, receipt, messageOptions); return; }
      if (command !== null) {
        if (!this.#modelCommands) throw new GatewayReadError(501, 'temporary command owner is not implemented');
        this.#checkAdmission(); this.#active.add(chat); try { await this.#command(peer, chat, content, command, turn, receipt, typeof envelope.locale === 'string' ? envelope.locale : undefined, structuredClone(envelope.session_mentions ?? null), attachments); } finally { this.#active.delete(chat); } return;
      }
      let displayed!: () => void; const displayDone = new Promise<void>(resolve => { displayed = resolve; }); this.#displayTails.set(chat, displayDone); this.#primaryTurns.set(chat, turn);
      this.#active.add(chat); const stream = new TemporaryDisplayStream(chat, turn, peer, () => !this.#closed && !this.#retired.has(peer) && this.#owners.get(chat) === peer); this.#streams.set(chat, stream); let accepted = false, outcome = 'completed';
      const unsubscribe = this.#bus.on('turn_completed', event => { if (event.context.sessionKey === `websocket:${chat}` && event.context.metadata.webui_turn_id === turn) outcome = event.outcome ?? 'completed'; });
      try {
        const result = await this.message(peer, chat, content, { ...messageOptions, onAccepted: mediaURLs => { accepted = true; this.#receipts.add(receipt); peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: true, ...(mediaURLs.length ? { media_urls: mediaURLs } : {}) }); } });
        if (this.#owners.get(chat) === peer) stream.finish(result?.content ?? '', outcome);
      } catch (error) {
        if (accepted && this.#owners.get(chat) === peer) stream.finish('', error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'failed');
        else if (!accepted && this.#owners.get(chat) === peer) throw error;
      } finally { unsubscribe(); this.#active.delete(chat); if (this.#primaryTurns.get(chat) === turn) this.#primaryTurns.delete(chat); if (this.#running.get(chat)?.turn === turn) this.#running.delete(chat); if (this.#streams.get(chat) === stream) this.#streams.delete(chat); if (this.#displayTails.get(chat) === displayDone) this.#displayTails.delete(chat); displayed(); }
    } catch (error) { if (!this.#retired.has(peer)) peer.send({ event: 'error', detail: error instanceof GatewayReadError ? error.message : 'temporary chat failed', ...correlation, ...(typeof envelope.turn_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(envelope.turn_id) ? { turn_id: envelope.turn_id } : {}), ...(typeof envelope.chat_id === 'string' ? { chat_id: envelope.chat_id } : {}) }); }
  }
  async #followup(peer: ChatPeer, chat: string, content: string, turn: string, receipt: string, options: TemporaryMessageOptions): Promise<void> {
    const queued = this.#followups.get(chat) ?? new Set<string>(); if (queued.size >= 64 || [...this.#followups.values()].reduce((count, values) => count + values.size, 0) >= 256) throw new GatewayReadError(503, 'private pending input capacity exceeded'); queued.add(turn); this.#followups.set(chat, queued);
    const precedingDisplay = this.#displayTails.get(chat), controller = new AbortController(); let displayed!: () => void; const displayDone = new Promise<void>(resolve => { displayed = resolve; }); this.#displayTails.set(chat, displayDone);
    let stream: TemporaryDisplayStream | undefined, outcome = 'completed';
    const started = this.#bus!.on('session_turn_started', async event => {
      if (event.context.sessionKey !== `websocket:${chat}` || event.context.metadata.webui_turn_id !== turn) return;
      await precedingDisplay; controller.signal.throwIfAborted(); this.authorize(peer, chat);
      stream = new TemporaryDisplayStream(chat, turn, peer, () => !this.#closed && !this.#retired.has(peer) && this.#owners.get(chat) === peer); this.#streams.set(chat, stream); this.#active.add(chat); this.#primaryTurns.set(chat, turn);
    }), completed = this.#bus!.on('turn_completed', event => { if (event.context.sessionKey === `websocket:${chat}` && event.context.metadata.webui_turn_id === turn) outcome = event.outcome ?? 'completed'; });
    try {
      const result = await this.message(peer, chat, content, { ...options, controller, onAccepted: mediaURLs => { this.#receipts.add(receipt); const running = this.#running.get(chat), active = running?.turn ?? this.#primaryTurns.get(chat); peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: !active, ...(mediaURLs.length ? { media_urls: mediaURLs } : {}), ...(active ? { active_turn_id: active } : {}), ...(running ? { started_at: running.startedAt } : {}) }); } });
      if (stream && this.#owners.get(chat) === peer) stream.finish(result?.content ?? '', outcome);
    } catch (error) {
      if (stream && this.#owners.get(chat) === peer) stream.finish('', controller.signal.aborted ? 'cancelled' : 'failed');
      else if (!controller.signal.aborted && this.#owners.get(chat) === peer) throw error;
    } finally {
      started(); completed(); if (stream) { if (this.#streams.get(chat) === stream) this.#streams.delete(chat); if (this.#primaryTurns.get(chat) === turn) { this.#primaryTurns.delete(chat); this.#active.delete(chat); } if (this.#running.get(chat)?.turn === turn) this.#running.delete(chat); }
      queued.delete(turn); if (!queued.size) this.#followups.delete(chat); void Promise.resolve(precedingDisplay).then(() => { if (this.#displayTails.get(chat) === displayDone) this.#displayTails.delete(chat); displayed(); });
    }
  }
  async #command(peer: ChatPeer, chat: string, content: string, command: Extract<GatewayCommandRequest, { kind: 'model' }> | { kind: 'stop' }, turn: string, receipt: string, locale?: string, sessionMentions?: unknown, attachments: readonly GatewayMessageAttachment[] = []): Promise<void> {
    this.#checkAdmission();
    const controller = new AbortController(), controllers = this.#controllers.get(chat) ?? new Set<AbortController>(); controllers.add(controller); this.#controllers.set(chat, controllers);
    const task = (async () => {
      const session = await this.#state.read(`websocket:${chat}`, controller.signal); this.authorize(peer, chat);
      if (!session || session.policy.persist) throw new GatewayReadError(404, 'temporary_chat_unavailable');
      const mentions = sessionMentions == null ? [] : await this.#sessionAccess!.normalizeMentions(sessionMentions, session.key, controller.signal); controller.signal.throwIfAborted(); this.authorize(peer, chat);
      const input = await this.#prepareMedia(peer, chat, session, attachments, controller.signal);
      if (command.kind === 'stop') { await this.message(peer, chat, content); this.authorize(peer, chat); peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: false, ...(input.mediaURLs.length ? { media_urls: input.mediaURLs } : {}) }); return; }
      const normalized = new InboundMessage({ channel: 'websocket', chatId: chat, senderId: 'webui', content, media: input.media.map(item => item.path) }); await referenceNonImageAttachments(normalized);
      const restored = gatewayCommandRequest(normalized.content), prepared = restored?.kind === 'model' ? await this.#modelCommands!.prepare(session.metadata, restored.args, locale) : this.#helpCommands.invalid('/model', true, locale); controller.signal.throwIfAborted(); this.authorize(peer, chat);
      const display = await commitCommandDisplay(this.#state, session, prepared, content, turn, controller.signal, { sessionMentions: mentions });
      controller.signal.throwIfAborted(); this.authorize(peer, chat); this.#receipts.add(receipt);
      peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: false, ...(input.mediaURLs.length ? { media_urls: input.mediaURLs } : {}) }); peer.send({ ...display.reply, chat_id: chat }); peer.send({ ...display.end, chat_id: chat }); peer.send({ event: 'session_updated', chat_id: chat, scope: 'thread' });
    })(), pending = this.#pending.get(chat) ?? new Set<Promise<unknown>>(); pending.add(task); this.#pending.set(chat, pending);
    try { await task; } finally { controllers.delete(controller); if (!controllers.size) this.#controllers.delete(chat); pending.delete(task); if (!pending.size) this.#pending.delete(chat); }
  }
  discard(owner: object, chat: string): Promise<void> { this.authorize(owner, chat); return this.#retire(owner, chat); }
  #retire(owner: object, chat: string): Promise<void> { const task = this.#discard(owner, chat); this.#disposals.add(task); void task.finally(() => this.#disposals.delete(task)).catch(() => {}); return task; }
  async #discard(owner: object, chat: string): Promise<void> {
    if (this.#owners.get(chat) !== owner) throw new GatewayReadError(404, 'temporary_chat_unavailable'); this.#owners.delete(chat); for (const receipt of this.#receipts) if (receipt.startsWith(chat + '\0')) this.#receipts.delete(receipt);
    for (const controller of this.#controllers.get(chat) ?? []) controller.abort(new AgentLoopCancellation('Temporary session discarded', false));
    // A paused admission has no registered loop jobs; controllers still revoke pre-loop owners.
    if (!this.#bus?.admission.paused) await this.#loop.stopSession(`websocket:${chat}`); await Promise.allSettled([...(this.#pending.get(chat) ?? [])]); await this.#displayTails.get(chat); this.#running.delete(chat); this.#generations.delete(chat); await this.#media?.revokePrivate(`websocket:${chat}`); await this.#localAttachments?.revokeSession(`websocket:${chat}`); await this.#state.discard(`websocket:${chat}`);
  }
  async disconnect(owner: object): Promise<void> { this.#retired.add(owner); for (const [chat, actual] of this.#owners) if (actual === owner) for (const controller of this.#controllers.get(chat) ?? []) controller.abort(new AgentLoopCancellation('Temporary owner disconnected', false)); await Promise.allSettled([...this.#creates].filter(([, actual]) => actual === owner).map(([task]) => task)); for (const [chat, actual] of [...this.#owners]) if (actual === owner) await this.#retire(owner, chat); }
  async close(): Promise<void> { this.#closed = true; for (const controllers of this.#controllers.values()) for (const controller of controllers) controller.abort(new AgentLoopCancellation('Temporary owner closed', false)); for (const owner of new Set([...this.#owners.values(), ...this.#creates.values()])) await this.disconnect(owner); await Promise.allSettled([...this.#disposals]); this.#unsubscribeOutbound?.(); this.#detachPendingWork?.(); }
}
