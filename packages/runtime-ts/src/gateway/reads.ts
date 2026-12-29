import { HistoryBackfill, recoveredIdentity, sessionMessageProvenance } from './history-backfill.ts';
import type { GatewayRunningTurnReader } from './lifecycle-events.ts';
import { normalizeSessionMentionsMetadata } from '../session/mentions.ts';
import type { GatewayMedia } from './media.ts';
import { projectTraces } from './trace.ts';
import { projectToolValue } from './tool-events.ts';
import { inlineContextGraph, contextSnapshot } from './context-graph.ts';
import { sessionContextPayload } from './session-context.ts';
import { createHash } from 'node:crypto';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { SessionState } from '../session/state.ts';
import { parseObject } from '../session/records.ts';
import { HistoryReader, HistoryFact, integer, string } from '../session/history.ts';
import type { HistoryTurn } from '../session/history.ts';
import { recoveryStateFromMetadata } from '../session/recovery.ts';
import { workspaceScopeFromMetadata } from '../security/workspace.ts';
import type { WorkspaceDefaults } from '../security/workspace.ts';
import { sessionHandleForName } from '../session/handles.ts';
export class GatewayReadError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export function websocketSessionKey(key: string): boolean { return /^websocket:[A-Za-z0-9_:-]{1,64}$/.test(key); }
type PageCursor = { turn: number; position: number };
const cursor = (turn: number, position = 0) => Buffer.from(JSON.stringify({ before_turn: turn, ...(position ? { position } : {}) })).toString('base64url');
function decodeCursor(value: string): PageCursor {
  try {
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(value)) throw new Error();
    const decoded: unknown = JSON.parse(Buffer.from(value, 'base64url').toString());
    if (!object(decoded) || !Number.isSafeInteger(decoded.before_turn) || Number(decoded.before_turn) < 0 || decoded.position !== undefined && (!Number.isSafeInteger(decoded.position) || Number(decoded.position) < 0)) throw new Error();
    return { turn: Number(decoded.before_turn), position: Number(decoded.position ?? 0) };
  } catch { throw new GatewayReadError(400, 'invalid navigation cursor'); }
}
const eventForKind: Record<string, string> = { compaction: 'context_compaction', fork_boundary: 'fork_marker', input: 'user_message', answer: 'message', answer_segment: 'stream_end', reasoning: 'message', reasoning_segment: 'reasoning_end', progress: 'message', tool_activity: 'message', file_activity: 'file_edit', completion: 'turn_end', model_request: 'model_request', answer_fragment: 'delta', reasoning_fragment: 'reasoning_delta' };
function projectFact(key: string, ordinal: number, position: number, fact: HistoryFact): ConfigObject | null {
  const event = eventForKind[fact.kind], content = fact.content;
  if (!event || ['media_paths', 'media', 'media_urls', '_local_media'].some(name => Object.hasOwn(content, name)) || content.session_mentions !== undefined && event !== 'user_message') throw new GatewayReadError(501, 'history projection requires an unimplemented gateway interface');
  const chat = key.slice('websocket:'.length), identity = fact.kind === 'input' && typeof content.input_id === 'string' && content.input_id ? `input:${chat}:${content.input_id}` : recoveredIdentity(fact) ?? `turn:${ordinal}:record:${position}`;
  const result: ConfigObject = { event, chat_id: chat, projection_id: `history-${createHash('sha256').update(`event\0${identity}`).digest('hex').slice(0, 20)}`, created_at_ms: fact.createdAtMs };
  if (fact.turnId) result.turn_id = fact.turnId;
  if (fact.phase && ['user', 'reasoning', 'activity', 'answer', 'complete'].includes(fact.phase)) result.turn_phase = fact.phase;
  if (fact.sequence !== null) result.turn_seq = fact.sequence;
  if (typeof content.input_id === 'string') result.input_id = content.input_id;
  if (event === 'user_message') {
    for (const field of ['cli_apps', 'mcp_presets']) if (Array.isArray(content[field])) { const rows = content[field].filter(object).map(row => ({ ...row })); if (rows.length) result[field] = rows; }
    const provenance = sessionMessageProvenance(content.session_message); if (provenance) result.provenance = { session_message: provenance };
 result.text = typeof content.text === 'string' ? content.text : ''; result.starts_turn = true; const mentions = normalizeSessionMentionsMetadata(content.session_mentions); if (mentions.length) result.session_mentions = mentions; }
  else if (['message', 'delta', 'stream_end', 'reasoning_delta', 'reasoning_end'].includes(event)) {
    if (typeof content.text === 'string' || event === 'message') result.text = typeof content.text === 'string' ? content.text : '';
    for (const name of ['stream_id', 'text_from_seq', 'response_input_ids']) if (content[name] !== undefined) result[name] = content[name];
    for (const name of ['resuming', 'merge_next', 'side_channel']) if (content[name] === true) result[name] = true;
    if (Array.isArray(content.tool_events)) {
      const tools = content.tool_events.filter(item => object(item) && ['start', 'end', 'error'].includes(String(item.phase)) && (typeof item.name === 'string' || object(item.function) && typeof item.function.name === 'string'));
      if (tools.length) result.tool_events = projectToolValue(tools);
    }
    if (['message', 'stream_end'].includes(event) && object(content.source) && ['cron', 'local_trigger', 'trigger'].includes(String(content.source.kind))) { result.source = { kind: content.source.kind! }; if (typeof content.source.label === 'string' && content.source.label.trim()) (result.source as ConfigObject).label = content.source.label.trim(); }
    if (content.render_as === 'text') result.render_as = 'text';
    if (['reasoning', 'progress', 'tool_activity'].includes(fact.kind)) result.kind = fact.kind === 'tool_activity' ? 'tool_hint' : fact.kind;
  } else if (event === 'context_compaction') {
    if (typeof content.compaction_id !== 'string' || !content.compaction_id || !['started', 'succeeded', 'failed', 'cancelled'].includes(String(content.phase)) || content.reason !== undefined && !['idle', 'context_pressure', 'manual', 'provider_native'].includes(String(content.reason))) return null;
    if (content.context_snapshot !== undefined) { const snapshot = contextSnapshot(content.context_snapshot); if (snapshot) result.context_snapshot = snapshot; }
    result.compaction_id = content.compaction_id; result.phase = content.phase; if (content.reason !== undefined) result.reason = content.reason; if (content.context_graph !== undefined) { const graph = inlineContextGraph(content.context_graph); if (graph) result.context_graph = graph; }
  } else if (event === 'file_edit') result.edits = Array.isArray(content.edits) ? content.edits.filter(object) : [];
  else if (event === 'model_request') {
    if (typeof content.request_id !== 'string' || !content.request_id || typeof content.run_id !== 'string' || !content.run_id || !Number.isSafeInteger(content.sequence) || Number(content.sequence) < 1 || !['started', 'completed', 'failed', 'cancelled'].includes(String(content.phase))) return null;
    for (const name of ['request_id', 'run_id', 'sequence', 'phase', 'request_usage', 'response_input_ids']) if (content[name] !== undefined) result[name] = content[name];
    if (content.context_graph !== undefined) { const graph = inlineContextGraph(content.context_graph); if (graph) result.context_graph = graph; }
  }
  if (['message', 'delta', 'stream_end'].includes(event) && content.response_sources !== undefined) {
    const sources: ConfigObject[] = []; let valid = Array.isArray(content.response_sources);
    if (Array.isArray(content.response_sources)) for (const source of content.response_sources) {
      if (!object(source) || ['provider', 'model', 'preset'].some(field => typeof source[field] !== 'string' || !source[field])) { valid = false; break; }
      const value = { provider: source.provider!, model: source.model!, preset: source.preset!, fallback: source.fallback === true }; if (!sources.some(previous => JSON.stringify(previous) === JSON.stringify(value))) sources.push(value);
    }
    result.response_sources = valid ? sources : [];
  }
  if (['message', 'model_request', 'turn_end'].includes(event) && typeof content.latency_ms === 'number' && content.latency_ms >= 0) result.latency_ms = Math.trunc(content.latency_ms);
  if (['model_request', 'turn_end'].includes(event)) {
    const usage = (value: unknown): ConfigObject | null => object(value) ? Object.fromEntries(Object.entries(value).filter(([, count]) => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)) : null;
    const total = usage(content.usage); if (total && Object.keys(total).length) result.usage = total;
    if (event === 'model_request' && content.request_usage !== undefined) { const request = usage(content.request_usage); result.request_usage = request && Object.keys(request).length ? request : null; }
    if (Array.isArray(content.round_usages)) { const rounds = content.round_usages.map(usage).filter((value): value is ConfigObject => value !== null); if (rounds.length || event === 'model_request') result.round_usages = event === 'model_request' ? rounds.slice(-8) : rounds; }
    if (typeof content.context_window_tokens === 'number' && content.context_window_tokens >= 0) result.context_window_tokens = Math.trunc(content.context_window_tokens);
    for (const field of ['outcome', 'failure_kind', 'failure_error_kind', 'failure_message']) if (typeof content[field] === 'string') result[field] = content[field];
    if (Number.isSafeInteger(content.failure_attempts)) result.failure_attempts = content.failure_attempts!;
    if (object(content.goal_state)) result.goal_state = content.goal_state;
  }
  return result;
}
/** Completed snapshots supersede their paired stream fragments, matching Python replay. */
function compactCompletedStreams(events: ConfigObject[]): ConfigObject[] {
  if (events.at(-1)?.event !== 'turn_end') return events;
  const pending = new Map<string, number[]>(), removed = new Set<number>();
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    if (!['delta', 'reasoning_delta', 'stream_end', 'reasoning_end'].includes(String(event.event))) continue;
    const phase = ['reasoning_delta', 'reasoning_end'].includes(String(event.event)) ? 'reasoning' : 'answer';
    const key = JSON.stringify([event.turn_id ?? '', event.turn_phase || phase, typeof event.stream_id === 'string' ? event.stream_id : '']);
    if (event.event === 'delta' || event.event === 'reasoning_delta') { const indexes = pending.get(key) ?? []; indexes.push(index); pending.set(key, indexes); continue; }
    const indexes = pending.get(key) ?? []; pending.delete(key);
    if (indexes.length && typeof event.text !== 'string') event.text = indexes.map(position => events[position].text || '').join('');
    for (const position of indexes) removed.add(position);
  }
  return events.filter((_event, index) => !removed.has(index));
}
/** Snapshot-scoped history projection with bounded complete and fragmented pages. */
export class GatewayReads {
  readonly #state: SessionState; readonly #defaults: WorkspaceDefaults; readonly #media?: GatewayMedia; readonly #running?: GatewayRunningTurnReader; readonly #legacyMedia: boolean;
  constructor(state: SessionState, defaults: WorkspaceDefaults, media?: GatewayMedia, running?: GatewayRunningTurnReader, legacyMedia = false) { this.#state = state; this.#defaults = defaults; this.#media = media; this.#running = running; this.#legacyMedia = legacyMedia; }
  async #project(key: string, ordinal: number, entries: readonly [number, HistoryFact][], metadata: ConfigObject, generation: string, enrich: boolean): Promise<ConfigObject[]> {
    const result: ConfigObject[] = [];
    for (const [position, fact] of entries) {
      let normalized = fact, paths: string[] | undefined, localPaths: string[] = [];
      if (fact.content.media_paths !== undefined) {
        if (!this.#media) throw new GatewayReadError(501, 'media projection is not implemented');
        if (!Array.isArray(fact.content.media_paths) || fact.content.media_paths.length > 5 || fact.content.media_paths.some(path => typeof path !== 'string')) throw new GatewayReadError(501, 'unsupported media projection');
        paths = fact.content.media_paths.filter((path): path is string => typeof path === 'string'); localPaths = Array.isArray(fact.content._local_media) ? fact.content._local_media.filter((path): path is string => typeof path === 'string' && paths!.includes(path)) : []; const { media_paths: _paths, _local_media: _local, ...content } = fact.content;
        normalized = new HistoryFact(fact.kind, content, { turnId: fact.turnId, phase: fact.phase, sequence: fact.sequence, createdAtMs: fact.createdAtMs });
      }
      const event = projectFact(key, ordinal, position, normalized); if (!event) continue;

      if (paths && enrich) event.media_urls = await this.#media!.descriptors(key, generation, metadata, paths, this.#legacyMedia ? paths : localPaths);
      result.push(event);
    }
    return result;
  }
  async sessions(signal?: AbortSignal): Promise<ConfigObject> {
    const handles = new Map([...(await this.#state.ensureSessionHandles(signal))].map(([key, name]) => [key, sessionHandleForName(key, name)]));
    const rows = await this.#state.snapshot(snapshot => snapshot.all('SELECT s.key,s.created_at,s.updated_at,s.visible_updated_at,s.title,s.preview,s.metadata,coalesce(h.updated_at_ms,0) AS history_time,coalesce(h.preview,\'\') AS history_preview FROM sessions s LEFT JOIN history_heads h ON s.key=h.session_key'), signal);
    const sessions: ConfigObject[] = [];
    for (const row of rows) {
      const key = string(row, 'key'), metadata = parseObject(row.metadata);
      if (!websocketSessionKey(key) || metadata._webui_preset_draft || metadata.session_type !== undefined && metadata.session_type !== 'conversation') continue;
      const local = metadata._nanobot_session_preset;
      const preset = object(local) ? local.base_preset ?? null : metadata._nanobot_model_preset ?? null;
      const options = object(local) && object(local.overrides) ? local.overrides : object(metadata._nanobot_model_options) ? metadata._nanobot_model_options : {};
      const activity = integer(row, 'history_time'), visible = typeof row.visible_updated_at === 'string' ? row.visible_updated_at : '';
      const historyTime = activity ? new Date(activity).toISOString().replace('Z', '').replace(/\.000$/, '') : '';
      const updated = activity > (Date.parse(visible) || 0) ? historyTime : visible;
      const result: ConfigObject = { key, created_at: string(row, 'created_at'), updated_at: updated || string(row, 'updated_at'), title: string(row, 'title'), preview: string(row, 'preview') || string(row, 'history_preview'), model_preset: preset, model_options: { reasoning_effort: options.reasoning_effort ?? null, codex_fast_mode: options.codex_fast_mode ?? null }, workspace_scope: (await workspaceScopeFromMetadata(metadata, this.#defaults)).payload(), project_locked: true };
      const recovery = recoveryStateFromMetadata(metadata); if (recovery) result.recovery_state = recovery;
      const handle = handles.get(key); if (handle) result.handle = { id: handle.id, name: handle.name };
      sessions.push(result);
    }
    sessions.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    return { sessions };
  }
  async context(key: string, signal?: AbortSignal): Promise<ConfigObject> {
    if (!websocketSessionKey(key)) throw new GatewayReadError(404, 'session not found');
    const session = await this.#state.read(key, signal);
    if (!session || !session.policy.persist || session.metadata._webui_preset_draft || session.metadata.session_type !== undefined && session.metadata.session_type !== 'conversation') throw new GatewayReadError(404, 'session not found');
    return sessionContextPayload(session);
  }
  async traceDetail(key: string, query: URLSearchParams, signal?: AbortSignal): Promise<ConfigObject> {
    if (!websocketSessionKey(key)) throw new GatewayReadError(404, 'session not found');
    const ref = query.get('ref'); if (!ref) throw new GatewayReadError(400, 'missing trace detail ref');
    const parsed = /^(\d{1,12})\.(history-[0-9a-f]{20})$/.exec(ref); if (!parsed) throw new GatewayReadError(404, 'trace detail not found');
    return this.#state.snapshot(async snapshot => {
      const row = (await snapshot.all('SELECT metadata FROM sessions WHERE key=?', [key]))[0]; if (!row) throw new GatewayReadError(404, 'session not found');
      const metadata = parseObject(row.metadata); if (metadata.session_type !== undefined && metadata.session_type !== 'conversation' || metadata._webui_preset_draft) throw new GatewayReadError(404, 'session not found');
      const reader = new HistoryReader(snapshot, key), ordinal = Number(parsed[1]), turn = (await reader.turns({ after: ordinal, before: ordinal + 1 }))[0];
      if (!turn || turn.recordCount > 4000 || turn.byteCount > 20 * 1024 * 1024) throw new GatewayReadError(404, 'trace detail not found');
      const entries = await reader.readEntries(ordinal), projected = projectTraces(compactCompletedStreams(await this.#project(key, ordinal, entries, metadata, (await reader.revision())![0], false)), ordinal);
      const detail = projected.details.get(ref); if (!detail) throw new GatewayReadError(404, 'trace detail not found'); return detail;
    }, signal);
  }
  async thread(key: string, query: URLSearchParams, signal?: AbortSignal): Promise<ConfigObject> {
    if (!websocketSessionKey(key)) throw new GatewayReadError(404, 'session not found');
    const rawLimit = query.get('limit');
    if (rawLimit !== null && rawLimit.trim() && !/^[+-]?\d+$/.test(rawLimit.trim())) throw new GatewayReadError(400, 'invalid limit');
    if (query.has('direction') && query.get('direction') !== 'latest') throw new GatewayReadError(400, 'invalid direction');
    if (query.has('after') && (query.has('before') || query.has('direction'))) throw new GatewayReadError(400, 'invalid navigation cursor');
    const before = query.has('before') ? decodeCursor(query.get('before')!) : undefined, after = query.has('after') ? decodeCursor(query.get('after')!) : undefined;
    const limit = Math.max(1, Math.min(1000, Number(rawLimit?.trim() || 160)));
    // A transient owner has no SQL/display facts; expose only the current empty running shape.
    const header = await this.#state.readHeader(key, signal);
    if (header && !header.policy.persist) {
      if (header.metadata.session_type !== undefined && header.metadata.session_type !== 'conversation' || header.metadata._webui_preset_draft) throw new GatewayReadError(404, 'webui thread not found');
      const running = this.#running?.(key, header.generation); if (!running) throw new GatewayReadError(404, 'webui thread not found');
      return { schemaVersion: 3, sessionKey: key, completed_turn_ids: [], has_pending_tool_calls: true, active_turn_id: running.turn, projection: 'events', events: [], workspace_scope: (await workspaceScopeFromMetadata(header.metadata, this.#defaults)).payload(), page: { before_cursor: null, has_more_before: false, after_cursor: null, has_more_after: false, loaded_event_count: 0, user_message_offset: 0 } };
    }
    // Resolve metadata and history in the same read snapshot; never create a session on a read.
    return this.#state.snapshot(async snapshot => {
      const row = (await snapshot.all('SELECT metadata FROM sessions WHERE key=?', [key]))[0];
      if (!row) throw new GatewayReadError(404, 'webui thread not found');
      const metadata = parseObject(row.metadata);
      if (metadata.session_type !== undefined && metadata.session_type !== 'conversation' || metadata._webui_preset_draft) throw new GatewayReadError(404, 'webui thread not found');
      const reader = new HistoryReader(snapshot, key), total = await reader.turnCount(), selected: { turn: HistoryTurn; events: ConfigObject[]; start: number; end: number; recovered: boolean; incomplete: boolean }[] = [];
      let count = 0, bytes = 0, records = 0; const backfill = new HistoryBackfill(snapshot, reader, key);
      const upper = before ? Math.min(before.turn + Number(before.position > 0), total) : total;
      for (const turn of await reader.turns({ before: upper, after: after?.turn ?? 0, reverse: after === undefined })) {
        const start = after?.turn === turn.ordinal ? Math.min(after.position, turn.recordCount) : 0;
        const end = before?.turn === turn.ordinal ? Math.min(before.position, turn.recordCount) : turn.recordCount;
        if (start >= end) continue;
        if (selected.length && (start > 0 || end < turn.recordCount || records + end - start > 4000 || bytes + turn.byteCount > 20 * 1024 * 1024)) break;
        const page = await reader.readEntryPage(turn.ordinal, { start, end, reverse: after === undefined, maxRecords: 4000 - records, maxBytes: 20 * 1024 * 1024 - bytes, allowOversized: !selected.length });
        const entries = page.entries; if (!entries.length) break;
        const firstPosition = entries[0][0], endPosition = entries.at(-1)![0] + 1;
        const partial = firstPosition > 0 || endPosition < turn.recordCount;
        if (selected.length && partial) break;
        const reconciled = await backfill.apply(turn.ordinal, entries, { start: firstPosition, end: endPosition, total: turn.recordCount });
        const projected = await this.#project(key, turn.ordinal, reconciled.entries, metadata, (await reader.revision())![0], true);
        const events = partial ? projected : projectTraces(compactCompletedStreams(projected), turn.ordinal).events;
        selected.push({ turn, events, start: firstPosition, end: endPosition, recovered: reconciled.recovered, incomplete: reconciled.entries.some(([, fact]) => fact.content.transcript_incomplete === true) }); records += entries.length; bytes += page.sourceBytes; const sourceEvents = entries.map(([, fact]) => ({ event: eventForKind[fact.kind], turn_id: fact.turnId, turn_phase: fact.phase, stream_id: fact.content.stream_id ?? '' })); count += Math.max(1, (partial ? sourceEvents : compactCompletedStreams(sourceEvents)).filter(event => event.event !== 'fork_marker').length);
        if (partial || count >= limit) break;
      }
      if (!selected.length) {
        const generation = (await reader.revision())![0], running = this.#running?.(key, generation);
        if (!running) throw new GatewayReadError(404, 'webui thread not found');
        return { schemaVersion: 3, sessionKey: key, completed_turn_ids: [], has_pending_tool_calls: true, active_turn_id: running.turn, projection: 'events', events: [], workspace_scope: (await workspaceScopeFromMetadata(metadata, this.#defaults)).payload(), page: { before_cursor: null, has_more_before: false, after_cursor: null, has_more_after: false, loaded_event_count: 0, user_message_offset: 0 } };
      }
      if (after === undefined) selected.reverse();
      const firstRef = selected[0], lastRef = selected.at(-1)!, first = firstRef.turn.ordinal, last = lastRef.turn.ordinal;
      const moreBefore = firstRef.start > 0 || first > 0, moreAfter = lastRef.end < lastRef.turn.recordCount || last + 1 < total;
      const partial = firstRef.start > 0 || firstRef.end < firstRef.turn.recordCount;
      const allEvents = selected.flatMap(item => item.events), completed = [...new Set(allEvents.filter(event => event.event === 'turn_end' && typeof event.turn_id === 'string' && !selected.some(item => item.incomplete && item.events.includes(event))).map(event => event.turn_id))];
      const visible = allEvents.filter(event => query.get('include_model_requests') === '1' || event.event !== 'model_request');
      const boundary = visible.findIndex(event => event.event === 'fork_marker');
      const events = visible.filter(event => event.event !== 'fork_marker');
      const generation = (await reader.revision())![0], running = this.#running?.(key, generation);
      const tail = [...allEvents].reverse().find(event => ['turn_end', 'user_message', 'message', 'delta', 'stream_end', 'reasoning_delta', 'reasoning_end', 'file_edit'].includes(String(event.event)));
      const pending = selected.some(item => item.incomplete) || (running ? !allEvents.some(event => event.event === 'turn_end' && event.turn_id === running.turn) : tail ? tail.event === 'message' ? ['tool_hint', 'progress', 'reasoning'].includes(String(tail.kind)) : !['turn_end', 'user_message'].includes(String(tail.event)) : false);
      return { ...(boundary < 0 ? {} : { fork_boundary_event_index: boundary }), schemaVersion: 3, sessionKey: key, completed_turn_ids: completed, has_pending_tool_calls: pending, active_turn_id: running?.turn ?? null, projection: 'events', events, workspace_scope: (await workspaceScopeFromMetadata(metadata, this.#defaults)).payload(), page: { history_generation: (await reader.revision())![0], before_cursor: moreBefore ? cursor(first, firstRef.start) : null, has_more_before: moreBefore, after_cursor: moreAfter ? lastRef.end < lastRef.turn.recordCount ? cursor(last, lastRef.end) : cursor(last + 1) : null, has_more_after: moreAfter, loaded_event_count: events.length, user_message_offset: await reader.userCountBefore(first, firstRef.start), ...(partial ? { truncated_oversized_turn: true, record_range: { turn: first, start: firstRef.start, end: firstRef.end }, ...(firstRef.recovered ? { recovered_answers: true } : {}) } : {}) } };
    }, signal);
  }
}
