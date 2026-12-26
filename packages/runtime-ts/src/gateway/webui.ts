import type { GatewayTranscription } from './transcription.ts';
import type { GatewayLocalAttachments, AttachmentScopeReader } from './local-attachments.ts';
import { object } from '../config/decoder.ts';
import type { GatewayFilePreviews } from './file-preview.ts';
import type { GatewayChat, ChatPeer } from './chat.ts';
import type { GatewayMutations } from './mutations.ts';
import type { GatewayTemporaryChats } from './temporary.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
/** Internal authenticated composition only; deliberately absent from public socket admission. */
export class GatewayWebUI {
  readonly #transcription?: GatewayTranscription; readonly #localAttachments?: GatewayLocalAttachments; readonly #previews?: GatewayFilePreviews; readonly #chat: GatewayChat; readonly #temporary: GatewayTemporaryChats; readonly #mutations: GatewayMutations;
  readonly #connections = new Set<ChatPeer>();
  readonly #retired = new WeakSet<ChatPeer>(); readonly #pending = new Set<Promise<void>>(); #closing: Promise<void> | undefined;
  constructor(owners: { transcription?: GatewayTranscription; chat: GatewayChat; temporary: GatewayTemporaryChats; mutations: GatewayMutations; previews?: GatewayFilePreviews; localAttachments?: GatewayLocalAttachments }) { this.#transcription = owners.transcription; this.#localAttachments = owners.localAttachments; this.#previews = owners.previews; this.#chat = owners.chat; this.#temporary = owners.temporary; this.#mutations = owners.mutations; }
  connect(authenticated: boolean, peer: ChatPeer): void { if (!authenticated) throw new GatewayReadError(403, 'access_denied'); if (this.#closing || this.#retired.has(peer)) throw new GatewayReadError(503, 'WebUI owner is closing'); this.#chat.connect(peer); this.#connections.add(peer); }
  dispatch(authenticatedWebui: boolean, peer: ChatPeer, client: string, fallback: string, frame: ConfigObject, authority: { localResources?: boolean; localBrowser?: boolean } = {}): Promise<void> {
    const task = this.#dispatch(authenticatedWebui, peer, client, fallback, frame, authority); this.#pending.add(task); void task.finally(() => this.#pending.delete(task)).catch(() => {}); return task;
  }
  async #dispatch(authenticated: boolean, peer: ChatPeer, client: string, fallback: string, frame: ConfigObject, authority: { localResources?: boolean; localBrowser?: boolean }): Promise<void> {
    if (!authenticated) throw new GatewayReadError(403, 'access_denied');
    if (this.#closing || this.#retired.has(peer)) throw new GatewayReadError(503, 'WebUI owner is closing');
    this.#chat.connect(peer); this.#connections.add(peer);
    if (frame.type === 'set_sidebar_state') { if (!object(frame.state)) { peer.send({ event: 'error', detail: 'invalid_sidebar_state' }); return; } try { await this.#mutations.setSidebarState(frame.state); } catch { peer.send({ event: 'error', detail: 'invalid_sidebar_state' }); } return; }
    if (frame.type === 'transcribe_audio' && this.#transcription) { await this.#transcription.dispatch(peer, frame); return; }
    if (frame.type === 'webui_request' && frame.action === 'attachment.inspect') { await this.#inspect(peer, frame); return; }
    if (frame.type === 'webui_request' && frame.action === 'temporary_chat.file_preview') { await this.#preview(peer, frame); return; }
    if (frame.type === 'webui_request') { peer.send(await this.#mutations.request(true, frame, { ...authority, peer })); return; }
    if (frame.type === 'discard_temporary_chat' && typeof frame.chat_id === 'string') { this.#temporary.authorize(peer, frame.chat_id); }
    if (['new_temporary_chat', 'discard_temporary_chat'].includes(String(frame.type)) || typeof frame.chat_id === 'string' && this.#temporary.isTemporary(frame.chat_id)) { await this.#temporary.dispatch(peer, true, frame); return; }
    await this.#chat.dispatch(peer, client, fallback, frame, true);
  }
  async #inspect(peer: ChatPeer, frame: ConfigObject): Promise<void> {
    const id = frame.request_id; if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) { peer.send({ event: 'error', detail: 'invalid webui request_id' }); return; }
    try {
      const payload = frame.payload; if (!object(payload) || Object.keys(payload).some(key => !['chat_id', 'path', 'workspace_scope'].includes(key)) || payload.chat_id != null && typeof payload.chat_id !== 'string' || typeof payload.path !== 'string') throw new GatewayReadError(400, 'invalid attachment request');
      if (!this.#localAttachments) throw new GatewayReadError(503, 'local attachment owner unavailable');
      const chat = typeof payload.chat_id === 'string' ? payload.chat_id : null;
      const readScope: AttachmentScopeReader = async signal => {
        if (this.#closing || this.#retired.has(peer)) throw new GatewayReadError(404, 'attachment scope unavailable');
        if (chat !== null && this.#temporary.isTemporary(chat)) return { scope: await this.#temporary.scope(peer, chat, signal), generation: null };
        return this.#chat.attachmentScope(chat, payload.workspace_scope, signal);
      };
      const result = await this.#localAttachments.inspect(peer, chat === null ? null : `websocket:${chat}`, payload.path, readScope); if (!this.#closing && !this.#retired.has(peer)) peer.send({ event: 'webui_response', request_id: id, ok: true, result });
    } catch (error) { if (!this.#closing && !this.#retired.has(peer)) peer.send({ event: 'webui_response', request_id: id, ok: false, error: { status: error instanceof GatewayReadError ? error.status : 500, message: error instanceof GatewayReadError ? error.message : 'local attachment inspection failed' } }); }
  }
  async #preview(peer: ChatPeer, frame: ConfigObject): Promise<void> {
    const id = frame.request_id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) { peer.send({ event: 'error', detail: 'invalid webui request_id' }); return; }
    try {
      const payload = frame.payload;
      if (!object(payload) || Object.keys(payload).some(key => !['chat_id', 'path', 'probe', 'metadata'].includes(key)) || typeof payload.chat_id !== 'string' || typeof payload.path !== 'string' || payload.probe !== undefined && typeof payload.probe !== 'boolean' || payload.metadata !== undefined && typeof payload.metadata !== 'boolean') throw new GatewayReadError(400, 'invalid preview request');
      if (!this.#previews) throw new GatewayReadError(503, 'file preview owner unavailable');
      const scope = await this.#temporary.scope(peer, payload.chat_id), query = new URLSearchParams({ path: payload.path, ...(payload.probe === true ? { probe: '1' } : {}), ...(payload.metadata === true ? { metadata: '1' } : {}) }), result = await this.#previews.forScope(scope, query);
      this.#temporary.authorize(peer, payload.chat_id); if (!this.#closing && !this.#retired.has(peer)) peer.send({ event: 'webui_response', request_id: id, ok: true, result });
    } catch (error) { if (!this.#closing && !this.#retired.has(peer)) peer.send({ event: 'webui_response', request_id: id, ok: false, error: { status: error instanceof GatewayReadError ? error.status : 500, message: error instanceof GatewayReadError ? error.message : 'file preview failed' } }); }
  }
  broadcastPairing(): void { for (const peer of this.#connections) if (!this.#retired.has(peer)) try { peer.send({ event: 'pairing_changed' }); } catch { this.#connections.delete(peer); } }
  broadcastSidebar(state: ConfigObject): void { for (const peer of this.#connections) if (!this.#retired.has(peer)) try { peer.send({ event: 'sidebar_state_updated', state }); } catch { this.#connections.delete(peer); } }
  async disconnect(peer: ChatPeer): Promise<void> { this.#retired.add(peer); this.#connections.delete(peer); this.#chat.detach(peer); await Promise.all([this.#temporary.disconnect(peer), this.#localAttachments?.revokeOwner(peer), this.#transcription?.disconnect(peer)]); }
  close(): Promise<void> {
    this.#closing ??= (async () => { const results = await Promise.allSettled([this.#chat.close(), this.#temporary.close(), this.#localAttachments?.close(), this.#transcription?.close()]); await Promise.allSettled([...this.#pending]); await this.#mutations.drain(); this.#connections.clear(); for (const result of results) if (result.status === 'rejected') throw result.reason; })(); return this.#closing;
  }
}
