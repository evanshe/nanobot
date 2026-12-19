import { gatewayCommandRequest } from './help-command.ts';
import type { GatewayCommandRequest, GatewayHelpCommands } from './help-command.ts';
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
type TemporaryMessageOptions = { turnId?: string; onAccepted?: () => void; publishCompletion?: boolean; streaming?: boolean; locale?: string; sessionMentions?: unknown; quotedContext?: ReturnType<typeof webuiQuoteRuntimeContext> };
const disabledTools = ['create_goal', 'update_goal', 'subagent', 'cron'];
/** Internal WebUI-only owner. The incomplete listener deliberately does not expose it. */
export class GatewayTemporaryChats {
  readonly #helpCommands?: Pick<GatewayHelpCommands, 'prepare'>; readonly #sessionAccess?: Pick<GatewaySessionAccess, 'normalizeMentions'>; readonly #modelCommands?: Pick<GatewayModelCommands, 'prepare'>;
  readonly #bus?: MessageBus<AgentRuntime>; readonly #creates = new Map<Promise<string>, object>(); #closed = false;
  readonly #detachPendingWork?: () => void; readonly #loop: AgentLoop; readonly #state: SessionState; readonly #workspace: string;
  readonly #owners = new Map<string, object>(); readonly #known = new Set<string>();
  readonly #retired = new WeakSet<object>(); readonly #active = new Set<string>(); readonly #receipts = new Set<string>();
  readonly #streams = new Map<string, TemporaryDisplayStream>(); readonly #unsubscribeOutbound?: () => void;
  readonly #controllers = new Map<string, Set<AbortController>>();
  readonly #pending = new Map<string, Set<Promise<unknown>>>();
  constructor(loop: AgentLoop, state: SessionState, workspace: string, bus?: MessageBus<AgentRuntime>, options: { helpCommands?: Pick<GatewayHelpCommands, 'prepare'>; modelCommands?: Pick<GatewayModelCommands, 'prepare'>; sessionAccess?: Pick<GatewaySessionAccess, 'normalizeMentions'> } = {}) { this.#helpCommands = options.helpCommands; this.#modelCommands = options.modelCommands; this.#sessionAccess = options.sessionAccess; this.#bus = bus; this.#detachPendingWork = bus?.admission.registerPendingWork(() => this.#creates.size > 0 || this.#pending.size > 0); this.#loop = loop; this.#state = state; this.#workspace = workspace; this.#unsubscribeOutbound = bus?.subscribeOutbound(message => { this.#streams.get(message.chatId)?.deliver(message); }); }
  #checkAdmission(): void { try { this.#bus?.admission.check(); } catch (error) { if (error instanceof RuntimeMaintenanceError) throw new GatewayReadError(503, error.message); throw error; } }
  create(owner: object, trustedWebui: boolean): Promise<string> { const task = this.#create(owner, trustedWebui); this.#creates.set(task, owner); void task.finally(() => this.#creates.delete(task)).catch(() => {}); return task; }
  async #create(owner: object, trustedWebui: boolean): Promise<string> {
    if (this.#closed || this.#retired.has(owner)) throw new GatewayReadError(404, 'temporary_chat_unavailable');
    if (!trustedWebui) throw new GatewayReadError(403, 'access_denied');
    this.#checkAdmission();
    const chat = randomUUID(), session = newSession(`websocket:${chat}`);
    session.metadata.workspace_scope = (await buildWorkspaceScope(this.#workspace, 'restricted', { sourceChannel: 'websocket' })).metadata();
    await this.#state.registerTransient(session, { persist: false, logContent: false, disabledTools });
    if (this.#closed || this.#retired.has(owner)) { await this.#state.discard(session.key); throw new GatewayReadError(404, 'temporary_chat_unavailable'); }
    this.#owners.set(chat, owner); this.#known.add(chat); return chat;
  }
  isTemporary(chat: string): boolean { return this.#known.has(chat); }
  authorize(owner: object, chat: string): void { if (this.#closed || this.#retired.has(owner) || this.#owners.get(chat) !== owner) throw new GatewayReadError(404, 'temporary_chat_unavailable'); }
  async scope(owner: object, chat: string): Promise<WorkspaceScope> {
    this.authorize(owner, chat); const header = await this.#state.readHeader(`websocket:${chat}`); this.authorize(owner, chat);
    if (!header || header.policy.persist) throw new GatewayReadError(404, 'temporary_chat_unavailable');
    const scope = await defaultWorkspaceScope(this.#workspace, true, { environment: {} }); this.authorize(owner, chat); return scope;
  }
  validateAttach(chat: string): void { if (this.#known.has(chat)) throw new GatewayReadError(404, 'temporary_chat_unavailable'); }
  message(owner: object, chat: string, content: string, options: TemporaryMessageOptions = {}): Promise<OutboundMessage<AgentRuntime> | null> {
    this.authorize(owner, chat);
    if (!content.trim() || content.length > 256000) throw new GatewayReadError(400, 'invalid message content');
    this.#checkAdmission();
    if (content.trim() === '/stop') { for (const controller of this.#controllers.get(chat) ?? []) controller.abort(new AgentLoopCancellation('Temporary session stopped', false)); return this.#loop.stopSession(`websocket:${chat}`).then(() => null); }
    if (content.trimStart().startsWith('/')) throw new GatewayReadError(501, 'temporary_chat_command_rejected');
    if (options.sessionMentions !== undefined && !this.#sessionAccess) throw new GatewayReadError(501, 'temporary session reference owner is not implemented');
    const controller = new AbortController(), controllers = this.#controllers.get(chat) ?? new Set<AbortController>(); controllers.add(controller); this.#controllers.set(chat, controllers);
    const task = this.#message(owner, chat, content, options, controller.signal), pending = this.#pending.get(chat) ?? new Set<Promise<unknown>>(); pending.add(task); this.#pending.set(chat, pending);
    void task.finally(() => { controllers.delete(controller); if (!controllers.size) this.#controllers.delete(chat); pending.delete(task); if (!pending.size) this.#pending.delete(chat); }).catch(() => {}); return task;
  }
  async #message(owner: object, chat: string, content: string, options: TemporaryMessageOptions, signal: AbortSignal): Promise<OutboundMessage<AgentRuntime> | null> {
    const session = await this.#state.read(`websocket:${chat}`); this.authorize(owner, chat);
    if (!session || session.policy.persist) throw new GatewayReadError(404, 'temporary_chat_unavailable');
    if (signal.aborted) throw new GatewayReadError(409, 'temporary turn cancelled before admission');
    const mentions = options.sessionMentions == null ? [] : await this.#sessionAccess!.normalizeMentions(options.sessionMentions, session.key, signal); this.authorize(owner, chat); signal.throwIfAborted();
    options.onAccepted?.(); signal.throwIfAborted();
    return this.#loop.processMessage(new InboundMessage({ sessionKeyOverride: session.key, sessionGeneration: session.generation, requireExistingSession: true, channel: 'websocket', chatId: chat, senderId: 'webui', content, metadata: { workspace_scope: session.metadata.workspace_scope, ...(options.quotedContext ? { _runtime_context_blocks: [options.quotedContext] } : {}), ...(mentions.length ? { session_mentions: mentions } : {}), ...(options.locale ? { locale: options.locale } : {}), ...(options.turnId ? { webui_turn_id: options.turnId } : {}) } }), { signal, allowInjection: false, enableStreaming: options.streaming === true, publishCompletion: options.publishCompletion === true });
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
      if (Object.keys(envelope).some(name => !['type', 'chat_id', 'content', 'turn_id', 'webui', 'locale', 'workspace_scope', 'session_mentions', 'quoted_context'].includes(name))) throw new GatewayReadError(501, 'temporary message options are not implemented');
      if (envelope.locale !== undefined && (typeof envelope.locale !== 'string' || !envelope.locale || envelope.locale.length > 64)) throw new GatewayReadError(400, 'invalid command locale');
      if (envelope.workspace_scope !== undefined) {
        try { const defaults = { defaultWorkspace: this.#workspace, defaultRestrictToWorkspace: true, environment: {} }, expected = await defaultWorkspaceScope(this.#workspace, true, defaults), selected = await validateWorkspaceScopePayload(envelope.workspace_scope, defaults); if (selected.projectPath !== expected.projectPath || !selected.restrictToWorkspace) throw new GatewayReadError(501, 'temporary workspace selection is not implemented'); } catch (error) { if (error instanceof WorkspaceScopeError) throw new GatewayReadError(error.status, error.message); throw error; }
      }
      const content = envelope.content, turn = envelope.turn_id ?? randomUUID();
      if (typeof content !== 'string' || !content.trim() || content.length > 256000 || typeof turn !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(turn) || envelope.webui !== undefined && typeof envelope.webui !== 'boolean') throw new GatewayReadError(400, 'invalid temporary message');
      if (envelope.session_mentions !== undefined && (envelope.webui !== true || !this.#sessionAccess)) throw new GatewayReadError(envelope.webui === true ? 501 : 403, envelope.webui === true ? 'temporary session reference owner is not implemented' : 'session references require an authenticated WebUI presentation');
      if (envelope.quoted_context !== undefined && envelope.webui !== true) throw new GatewayReadError(403, 'quoted context requires an authenticated WebUI presentation');
      if (content.trim() === '/stop') { await this.message(peer, chat, content); peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: false }); return; }
      if (this.#active.has(chat)) throw new GatewayReadError(409, 'chat already has an active turn');
      const receipt = `${chat}\0${turn}`; if (this.#receipts.has(receipt)) throw new GatewayReadError(409, 'turn_id was already accepted');
      if (this.#receipts.size >= 4096) throw new GatewayReadError(503, 'temporary receipt capacity exceeded');
      const command = gatewayCommandRequest(content);
      if (command !== null) {
        if (command.kind === 'model' ? !this.#modelCommands : !this.#helpCommands) throw new GatewayReadError(501, 'temporary command owner is not implemented');
        this.#checkAdmission(); this.#active.add(chat); try { await this.#command(peer, chat, content, command, turn, receipt, typeof envelope.locale === 'string' ? envelope.locale : undefined, structuredClone(envelope.session_mentions ?? null)); } finally { this.#active.delete(chat); } return;
      }
      this.#active.add(chat); const stream = new TemporaryDisplayStream(chat, turn, peer, () => !this.#closed && !this.#retired.has(peer) && this.#owners.get(chat) === peer); this.#streams.set(chat, stream); let accepted = false, outcome = 'completed';
      const unsubscribe = this.#bus.on('turn_completed', event => { if (event.context.sessionKey === `websocket:${chat}` && event.context.metadata.webui_turn_id === turn) outcome = event.outcome ?? 'completed'; });
      try {
        const result = await this.message(peer, chat, content, { turnId: turn, publishCompletion: true, streaming: true, quotedContext: webuiQuoteRuntimeContext(envelope.quoted_context), ...(envelope.session_mentions === undefined ? {} : { sessionMentions: structuredClone(envelope.session_mentions) }), ...(typeof envelope.locale === 'string' ? { locale: envelope.locale } : {}), onAccepted: () => { accepted = true; this.#receipts.add(receipt); peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: true }); } });
        if (this.#owners.get(chat) === peer) stream.finish(result?.content ?? '', outcome);
      } catch (error) {
        if (accepted && this.#owners.get(chat) === peer) stream.finish('', error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'failed');
        else if (!accepted && this.#owners.get(chat) === peer) throw error;
      } finally { unsubscribe(); this.#active.delete(chat); this.#streams.delete(chat); }
    } catch (error) { if (!this.#retired.has(peer)) peer.send({ event: 'error', detail: error instanceof GatewayReadError ? error.message : 'temporary chat failed', ...correlation, ...(typeof envelope.turn_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(envelope.turn_id) ? { turn_id: envelope.turn_id } : {}), ...(typeof envelope.chat_id === 'string' ? { chat_id: envelope.chat_id } : {}) }); }
  }
  async #command(peer: ChatPeer, chat: string, content: string, command: GatewayCommandRequest, turn: string, receipt: string, locale?: string, sessionMentions?: unknown): Promise<void> {
    const controller = new AbortController(), controllers = this.#controllers.get(chat) ?? new Set<AbortController>(); controllers.add(controller); this.#controllers.set(chat, controllers);
    const task = (async () => {
      const session = await this.#state.read(`websocket:${chat}`, controller.signal); this.authorize(peer, chat);
      if (!session || session.policy.persist) throw new GatewayReadError(404, 'temporary_chat_unavailable');
      const mentions = sessionMentions == null ? [] : await this.#sessionAccess!.normalizeMentions(sessionMentions, session.key, controller.signal); controller.signal.throwIfAborted(); this.authorize(peer, chat);
      const prepared = command.kind === 'model' ? await this.#modelCommands!.prepare(session.metadata, command.args, locale) : await this.#helpCommands!.prepare(locale); controller.signal.throwIfAborted(); this.authorize(peer, chat);
      const display = await commitCommandDisplay(this.#state, session, prepared, content, turn, controller.signal, { sessionMentions: mentions });
      controller.signal.throwIfAborted(); this.authorize(peer, chat); this.#receipts.add(receipt);
      peer.send({ event: 'message_accepted', chat_id: chat, turn_id: turn, starts_turn: false }); peer.send({ ...display.reply, chat_id: chat }); peer.send({ ...display.end, chat_id: chat }); peer.send({ event: 'session_updated', chat_id: chat, scope: 'thread' });
    })(), pending = this.#pending.get(chat) ?? new Set<Promise<unknown>>(); pending.add(task); this.#pending.set(chat, pending);
    try { await task; } finally { controllers.delete(controller); if (!controllers.size) this.#controllers.delete(chat); pending.delete(task); if (!pending.size) this.#pending.delete(chat); }
  }
  discard(owner: object, chat: string): Promise<void> { this.authorize(owner, chat); return this.#discard(owner, chat); }
  async #discard(owner: object, chat: string): Promise<void> {
    if (this.#owners.get(chat) !== owner) throw new GatewayReadError(404, 'temporary_chat_unavailable'); this.#owners.delete(chat); for (const receipt of this.#receipts) if (receipt.startsWith(chat + '\0')) this.#receipts.delete(receipt);
    for (const controller of this.#controllers.get(chat) ?? []) controller.abort(new AgentLoopCancellation('Temporary session discarded', false));
    // A paused admission has no registered loop jobs; controllers still revoke pre-loop owners.
    if (!this.#bus?.admission.paused) await this.#loop.stopSession(`websocket:${chat}`); await Promise.allSettled([...(this.#pending.get(chat) ?? [])]); await this.#state.discard(`websocket:${chat}`);
  }
  async disconnect(owner: object): Promise<void> { this.#retired.add(owner); for (const [chat, actual] of this.#owners) if (actual === owner) for (const controller of this.#controllers.get(chat) ?? []) controller.abort(new AgentLoopCancellation('Temporary owner disconnected', false)); await Promise.allSettled([...this.#creates].filter(([, actual]) => actual === owner).map(([task]) => task)); for (const [chat, actual] of [...this.#owners]) if (actual === owner) await this.#discard(owner, chat); }
  async close(): Promise<void> { this.#closed = true; for (const controllers of this.#controllers.values()) for (const controller of controllers) controller.abort(new AgentLoopCancellation('Temporary owner closed', false)); for (const owner of new Set([...this.#owners.values(), ...this.#creates.values()])) await this.disconnect(owner); this.#unsubscribeOutbound?.(); this.#detachPendingWork?.(); }
}
