import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { workspaceScopeFromMetadata } from '../security/workspace.ts';
import type { WorkspaceDefaults } from '../security/workspace.ts';
import { hiddenHistory, parseObject, publicHistoryMessage, textContent } from '../session/records.ts';
import type { SessionState } from '../session/state.ts';
import { automationSessionGeneration } from './automation-models.ts';
import { GatewayReadError, websocketSessionKey } from './reads.ts';
import { activeSubagentStates, isSubagentId, subagentKey, taskSnapshot } from './subagent-status.ts';
import type { SubagentOwner, SubagentStatus } from './subagent-status.ts';
import type { GatewaySubagents } from './subagents.ts';
import { projectToolValue } from './tool-events.ts';

const unavailable = () => new GatewayReadError(404, 'task unavailable');
export const subagentCapabilities = ['webui.subagents.v1', 'webui.subagents.events.v1', 'webui.subagents.history.v1', 'webui.subagents.summary-recovery.v1'];

export class GatewaySubagentReads {
  readonly #sessions: SessionState;
  readonly #tasks: GatewaySubagents;
  readonly #defaults: WorkspaceDefaults;
  constructor(sessions: SessionState, tasks: GatewaySubagents, defaults: WorkspaceDefaults) {
    this.#sessions = sessions;
    this.#tasks = tasks;
    this.#defaults = defaults;
  }

  async #owner(key: string): Promise<SubagentOwner | null> {
    if (!websocketSessionKey(key)) throw unavailable();
    const generation = automationSessionGeneration(await this.#sessions.readHeader(key));
    return generation ? { key, generation, durable: true, logContent: true, turnId: null } : null;
  }

  async list(key: string, query: URLSearchParams): Promise<ConfigObject> {
    const scope = query.getAll('scope'), turns = query.getAll('turn_id'), tracked = query.getAll('track');
    if (scope.length && (scope.length !== 1 || scope[0] !== 'window')) throw new GatewayReadError(400, 'invalid task scope');
    if (scope.length && (turns.length + tracked.length > 512 || [...turns, ...tracked].some(value => !value || value.length > 512))) throw new GatewayReadError(400, 'invalid task window');
    const owner = await this.#owner(key);
    return { tasks: owner ? await this.#tasks.list(owner, scope.length ? { turns, tracked } : undefined) : [] };
  }

  async cancel(payload: ConfigObject): Promise<SubagentStatus> {
    const { session_key: key, task_id: id } = payload;
    if (typeof key !== 'string' || !websocketSessionKey(key)) throw new GatewayReadError(400, 'invalid session key');
    if (typeof id !== 'string' || !id.trim()) throw new GatewayReadError(400, 'missing task id');
    const owner = await this.#owner(key);
    if (!owner) throw unavailable();
    return this.#tasks.cancel(owner, id);
  }

  async resumeSummary(payload: ConfigObject): Promise<ConfigObject> {
    const { session_key: key, task_id: id, confirmed } = payload;
    if (typeof key !== 'string' || typeof id !== 'string' || !isSubagentId(id)) throw unavailable();
    if (confirmed !== true) throw new GatewayReadError(400, 'Subagent summary recovery requires explicit confirmation');
    const owner = await this.#owner(key);
    if (!owner) throw unavailable();
    await this.#tasks.resumeSummary(owner, id);
    return { task_id: id, status: 'completed' };
  }

  async thread(key: string, id: string, signal?: AbortSignal): Promise<ConfigObject> {
    const owner = await this.#owner(key);
    if (!owner || !isSubagentId(id)) throw unavailable();
    const child = subagentKey(id), chat = owner.key.slice(10);
    return this.#sessions.snapshot(async snapshot => {
      const [parent] = await snapshot.all('SELECT generation, metadata FROM sessions WHERE key=?', [owner.key]);
      const [row] = await snapshot.all('SELECT generation, metadata FROM sessions WHERE key=?', [child]);
      if (!parent || parent.generation !== owner.generation || !row || typeof row.generation !== 'string') throw unavailable();
      const metadata = parseObject(row.metadata), status = taskSnapshot(metadata, id);
      if (!status || metadata.parent_session_key !== owner.key || metadata.parent_generation !== owner.generation) throw unavailable();
      const rows = await snapshot.all('SELECT position, record FROM messages WHERE session_key=? ORDER BY position DESC LIMIT 400', [child]);
      const events: ConfigObject[] = [];
      for (const entry of rows.reverse()) {
        const raw = parseObject(entry.record);
        if (hiddenHistory(raw)) continue;
        const message = publicHistoryMessage(raw), text = textContent(message.content), position = Number(entry.position);
        const time = typeof message.timestamp === 'string' ? Date.parse(message.timestamp) : NaN;
        const base = { chat_id: chat, turn_id: id, created_at_ms: Number.isFinite(time) ? time : Math.trunc(status.created_at * 1000) };
        const label = 'child:' + id + ':' + position;
        if (message.role === 'user' && text) {
          events.push({ ...base, event: 'user_message', projection_id: label, turn_phase: 'user', input_id: label, text: text.slice(0, 64_000), starts_turn: position === 0 });
        } else if (message.role === 'assistant') {
          if (Array.isArray(message.tool_calls)) {
            const toolEvents = message.tool_calls.flatMap(tool => object(tool) && object(tool.function) && typeof tool.function.name === 'string'
              ? [{ name: tool.function.name, phase: 'start', ...(typeof tool.id === 'string' ? { call_id: tool.id } : {}) }] : []);
            if (toolEvents.length) events.push({ ...base, event: 'message', projection_id: label + ':tools', turn_phase: 'activity', kind: 'tool_hint', text: '', tool_events: projectToolValue(toolEvents) });
          }
          if (text) events.push({ ...base, event: 'message', projection_id: label, turn_phase: 'answer', text: text.slice(0, 64_000) });
        } else if (message.role === 'tool' && typeof message.name === 'string') {
          events.push({ ...base, event: 'message', projection_id: label, turn_phase: 'activity', kind: 'tool_hint', text: '',
            tool_events: projectToolValue([{ name: message.name, phase: 'end', ...(typeof message.tool_call_id === 'string' ? { call_id: message.tool_call_id } : {}),
              detail: text.slice(0, 12_000) }]) });
        }
      }
      const active = activeSubagentStates.has(status.state);
      if (!active) events.push({ event: 'turn_end', chat_id: chat, turn_id: id,
        projection_id: 'child:' + id + ':complete', turn_phase: 'complete', outcome: status.state === 'done' ? 'completed' : status.state,
        created_at_ms: Math.trunc((status.completed_at ?? status.created_at) * 1000) });
      const workspace = await workspaceScopeFromMetadata(parseObject(parent.metadata), this.#defaults);
      return { schemaVersion: 3, sessionKey: child, projection: 'events', events, workspace_scope: workspace.payload(),
        active_turn_id: active ? id : null, has_pending_tool_calls: active, completed_turn_ids: active ? [] : [id],
        page: { history_generation: row.generation, before_cursor: null, has_more_before: false, after_cursor: null,
          has_more_after: false, loaded_event_count: events.length, user_message_offset: 0 } };
    }, signal);
  }
}
