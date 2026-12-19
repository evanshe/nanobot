import { randomUUID } from 'node:crypto';
import type { AgentLoop, AgentRuntime } from '../agent/loop.ts';
import type { OutboundMessage } from '../bus/index.ts';
import type { SessionState } from '../session/state.ts';
import { newSession } from '../session/records.ts';
import { buildWorkspaceScope } from '../security/workspace.ts';
import { GatewayReadError } from './reads.ts';
const disabledTools = ['create_goal', 'update_goal', 'subagent', 'cron'];
/** Internal WebUI-only owner. The incomplete listener deliberately does not expose it. */
export class GatewayTemporaryChats {
  readonly #loop: AgentLoop; readonly #state: SessionState; readonly #workspace: string;
  readonly #owners = new Map<string, object>(); readonly #known = new Set<string>();
  readonly #pending = new Map<string, Set<Promise<unknown>>>();
  constructor(loop: AgentLoop, state: SessionState, workspace: string) { this.#loop = loop; this.#state = state; this.#workspace = workspace; }
  async create(owner: object, trustedWebui: boolean): Promise<string> {
    if (!trustedWebui) throw new GatewayReadError(403, 'access_denied');
    const chat = randomUUID(), session = newSession(`websocket:${chat}`);
    session.metadata.workspace_scope = (await buildWorkspaceScope(this.#workspace, 'restricted', { sourceChannel: 'websocket' })).metadata();
    await this.#state.registerTransient(session, { persist: false, logContent: false, disabledTools });
    this.#owners.set(chat, owner); this.#known.add(chat); return chat;
  }
  isTemporary(chat: string): boolean { return this.#known.has(chat); }
  authorize(owner: object, chat: string): void { if (this.#owners.get(chat) !== owner) throw new GatewayReadError(404, 'temporary_chat_unavailable'); }
  validateAttach(chat: string): void { if (this.#known.has(chat)) throw new GatewayReadError(404, 'temporary_chat_unavailable'); }
  message(owner: object, chat: string, content: string): Promise<OutboundMessage<AgentRuntime> | null> {
    this.authorize(owner, chat);
    if (!content.trim() || content.length > 256000) throw new GatewayReadError(400, 'invalid message content');
    if (content.trim() === '/stop') return this.#loop.stopSession(`websocket:${chat}`).then(() => null);
    if (content.trimStart().startsWith('/')) throw new GatewayReadError(501, 'temporary_chat_command_rejected');
    const task = this.#message(owner, chat, content), pending = this.#pending.get(chat) ?? new Set<Promise<unknown>>(); pending.add(task); this.#pending.set(chat, pending);
    void task.finally(() => { pending.delete(task); if (!pending.size) this.#pending.delete(chat); }).catch(() => {}); return task;
  }
  async #message(owner: object, chat: string, content: string): Promise<OutboundMessage<AgentRuntime> | null> {
    const session = await this.#state.read(`websocket:${chat}`); this.authorize(owner, chat);
    if (!session || session.policy.persist) throw new GatewayReadError(404, 'temporary_chat_unavailable');
    return this.#loop.processDirect(content, { sessionKey: session.key, channel: 'websocket', chatId: chat, metadata: { workspace_scope: session.metadata.workspace_scope }, allowInjection: false, enableStreaming: false });
  }
  async discard(owner: object, chat: string): Promise<void> {
    this.authorize(owner, chat); this.#owners.delete(chat);
    await this.#loop.stopSession(`websocket:${chat}`); await Promise.allSettled([...(this.#pending.get(chat) ?? [])]); await this.#state.discard(`websocket:${chat}`);
  }
  async disconnect(owner: object): Promise<void> { for (const [chat, actual] of [...this.#owners]) if (actual === owner) await this.discard(owner, chat); }
}
