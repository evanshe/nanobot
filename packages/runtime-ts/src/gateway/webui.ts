import type { GatewayChat, ChatPeer } from './chat.ts';
import type { GatewayMutations } from './mutations.ts';
import type { GatewayTemporaryChats } from './temporary.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
/** Internal authenticated composition only; deliberately absent from public socket admission. */
export class GatewayWebUI {
  readonly #chat: GatewayChat; readonly #temporary: GatewayTemporaryChats; readonly #mutations: GatewayMutations;
  readonly #retired = new WeakSet<ChatPeer>(); readonly #pending = new Set<Promise<void>>(); #closing: Promise<void> | undefined;
  constructor(owners: { chat: GatewayChat; temporary: GatewayTemporaryChats; mutations: GatewayMutations }) { this.#chat = owners.chat; this.#temporary = owners.temporary; this.#mutations = owners.mutations; }
  dispatch(authenticatedWebui: boolean, peer: ChatPeer, client: string, fallback: string, frame: ConfigObject, authority: { localBrowser?: boolean } = {}): Promise<void> {
    const task = this.#dispatch(authenticatedWebui, peer, client, fallback, frame, authority); this.#pending.add(task); void task.finally(() => this.#pending.delete(task)).catch(() => {}); return task;
  }
  async #dispatch(authenticated: boolean, peer: ChatPeer, client: string, fallback: string, frame: ConfigObject, authority: { localBrowser?: boolean }): Promise<void> {
    if (!authenticated) throw new GatewayReadError(403, 'access_denied');
    if (this.#closing || this.#retired.has(peer)) throw new GatewayReadError(503, 'WebUI owner is closing');
    if (frame.type === 'webui_request') { peer.send(await this.#mutations.request(true, frame, authority)); return; }
    if (['new_temporary_chat', 'discard_temporary_chat'].includes(String(frame.type)) || typeof frame.chat_id === 'string' && this.#temporary.isTemporary(frame.chat_id)) { await this.#temporary.dispatch(peer, true, frame); return; }
    await this.#chat.dispatch(peer, client, fallback, frame);
  }
  async disconnect(peer: ChatPeer): Promise<void> { this.#retired.add(peer); this.#chat.detach(peer); await this.#temporary.disconnect(peer); }
  close(): Promise<void> {
    this.#closing ??= (async () => { const results = await Promise.allSettled([this.#chat.close(), this.#temporary.close()]); await Promise.allSettled([...this.#pending]); await this.#mutations.drain(); for (const result of results) if (result.status === 'rejected') throw result.reason; })(); return this.#closing;
  }
}
