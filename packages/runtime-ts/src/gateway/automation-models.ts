import { automationJson } from './automation-json.ts';
import { createHash } from 'node:crypto';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { isAutomationDeadline } from './automation-schedule.ts';
import type { AutomationSchedule } from './automation-schedule.ts';
import { stripPythonWhitespace } from '../python-text.ts';
export function automationSessionGeneration(header: { generation: string; metadata: ConfigObject; policy: { persist: boolean } } | null): string | null {
  return header?.policy.persist && !header.metadata._webui_preset_draft &&
    (header.metadata.session_type === undefined || header.metadata.session_type === 'conversation') ? header.generation : null;
}

export function automationMessage(value: Json | undefined): value is string {
  return typeof value === 'string' && value.length <= 32_000 && Boolean(stripPythonWhitespace(value));
}

export type AutomationRun = { run_at_ms: number; status: Json; duration_ms: number; error: Json; run_id: string | null; session_key: Json };
export type AutomationJob = { id: string; name: string; enabled: boolean; schedule: AutomationSchedule; payload: ConfigObject; state: { next_run_at_ms: number | null; last_run_at_ms: number | null; last_status: Json; last_error: Json; run_history: AutomationRun[] }; created_at_ms: number; updated_at_ms: number; delete_after_run: boolean };
export type AutomationTrigger = { id: string; name: string; enabled: boolean; channel: string; chat_id: string; session_key: string; sender_id: string; session_generation?: string; origin_metadata: ConfigObject; created_at_ms: number; updated_at_ms: number; last_message: string; last_run_at_ms: number | null; last_status: Json; last_error: Json; run_history: AutomationRun[] };
const get = (value: ConfigObject, camel: string, snake: string, fallback: Json = null): Json => Object.hasOwn(value, camel) ? value[camel] : Object.hasOwn(value, snake) ? value[snake] : fallback;
const obj = (value: Json | undefined): ConfigObject => object(value) ? value : {};
const text = (value: Json | undefined, fallback = '') => typeof value === 'string' ? value : value === null || value === undefined ? fallback : String(value);
const integer = (value: Json | undefined, fallback: number | null = 0): number | null => { if (value === null || value === undefined || value === '') return fallback; const parsed = typeof value === 'boolean' ? Number(value) : typeof value === 'number' ? Math.trunc(value) : typeof value === 'string' && /^[+-]?\d+$/.test(value.trim()) ? Number(value) : NaN; if (!Number.isSafeInteger(parsed)) throw new Error('automation integer exceeds supported range'); return parsed; };
const truthy = (value: Json | undefined): boolean => Array.isArray(value) ? !!value.length : object(value) ? !!Object.keys(value).length : !!value;
function run(raw: ConfigObject, trigger: boolean): AutomationRun { const id = get(raw, 'runId', 'run_id'); return { run_at_ms: integer(get(raw, 'runAtMs', 'run_at_ms', 0))!, status: trigger ? text(raw.status || 'error') : raw.status ?? null, duration_ms: trigger ? 0 : integer(get(raw, 'durationMs', 'duration_ms', 0))!, error: raw.error ?? null, run_id: typeof id === 'string' ? id : null, session_key: get(raw, 'sessionKey', 'session_key') }; }
const history = (value: Json, trigger = false): AutomationRun[] => { if (!Array.isArray(value)) throw new Error('invalid automation run history'); return value.filter(object).map(item => run(item, trigger)); };
export function decodeAutomationJob(raw: ConfigObject): AutomationJob {
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string' || !object(raw.schedule)) throw new Error('invalid automation job'); const schedule = raw.schedule, payload = obj(raw.payload), state = obj(raw.state);
  const p: ConfigObject = { kind: payload.kind ?? 'agent_turn', message: payload.message ?? '', deliver: payload.deliver ?? false, channel: payload.channel ?? null, to: payload.to ?? null, channel_meta: obj(get(payload, 'channelMeta', 'channel_meta', {})), session_key: get(payload, 'sessionKey', 'session_key'), origin_channel: get(payload, 'originChannel', 'origin_channel'), origin_chat_id: get(payload, 'originChatId', 'origin_chat_id'), origin_metadata: obj(get(payload, 'originMetadata', 'origin_metadata', {})), binding_version: integer(get(payload, 'bindingVersion', 'binding_version', 0)) };
  const generation = get(payload, 'sessionGeneration', 'session_generation');
  if (typeof generation === 'string' && generation) p.session_generation = generation;
  let invalidDeadline = false;
  const deadline = (value: Json): number | null => {
    try {
      const parsed = integer(value, null);
      if (parsed === null || isAutomationDeadline(parsed)) return parsed;
    } catch { /* Preserve the recoverable job with a safe disabled schedule. */ }
    invalidDeadline = true;
    return null;
  };
  const decodedSchedule: AutomationSchedule = { kind: schedule.kind as AutomationSchedule['kind'],
    at_ms: deadline(get(schedule, 'atMs', 'at_ms')), every_ms: deadline(get(schedule, 'everyMs', 'every_ms')),
    expr: schedule.expr as string ?? null, tz: schedule.tz as string ?? null };
  const next = deadline(get(state, 'nextRunAtMs', 'next_run_at_ms'));
  return {
    id: raw.id, name: raw.name, enabled: !invalidDeadline && truthy(raw.enabled ?? true), schedule: decodedSchedule, payload: p,
    state: { next_run_at_ms: invalidDeadline ? null : next, last_run_at_ms: integer(get(state, 'lastRunAtMs', 'last_run_at_ms'), null),
      last_status: invalidDeadline ? 'error' : get(state, 'lastStatus', 'last_status'),
      last_error: invalidDeadline ? 'Automation schedule contains an unsupported timestamp.' : get(state, 'lastError', 'last_error'),
      run_history: history(get(state, 'runHistory', 'run_history', [])) },
    created_at_ms: integer(get(raw, 'createdAtMs', 'created_at_ms', 0))!, updated_at_ms: integer(get(raw, 'updatedAtMs', 'updated_at_ms', 0))!,
    delete_after_run: truthy(get(raw, 'deleteAfterRun', 'delete_after_run', false)),
  };
}
export function decodeAutomationTrigger(raw: ConfigObject): AutomationTrigger { if (raw.id === undefined) throw new Error('invalid local trigger'); const id = text(raw.id); return { id, name: text(raw.name || id), enabled: truthy(raw.enabled ?? true), channel: text(raw.channel || ''), chat_id: text(get(raw, 'chatId', 'chat_id', '')), session_key: text(get(raw, 'sessionKey', 'session_key', '')), sender_id: text(get(raw, 'senderId', 'sender_id', 'trigger') || 'trigger'), ...(typeof get(raw, 'sessionGeneration', 'session_generation') === 'string' ? { session_generation: String(get(raw, 'sessionGeneration', 'session_generation')) } : {}), origin_metadata: obj(get(raw, 'originMetadata', 'origin_metadata', {})), created_at_ms: integer(get(raw, 'createdAtMs', 'created_at_ms', 0))!, updated_at_ms: integer(get(raw, 'updatedAtMs', 'updated_at_ms', 0))!, last_message: text(get(raw, 'lastMessage', 'last_message', '') || ''), last_run_at_ms: integer(get(raw, 'lastRunAtMs', 'last_run_at_ms'), null), last_status: get(raw, 'lastStatus', 'last_status'), last_error: get(raw, 'lastError', 'last_error'), run_history: history(get(raw, 'runHistory', 'run_history', []), true) }; }
export function boundAutomation(job: AutomationJob): boolean { const p = job.payload; return p.kind === 'agent_turn' && typeof p.session_key === 'string' && !!p.session_key && typeof p.origin_channel === 'string' && !!p.origin_channel && typeof p.origin_chat_id === 'string' && !!p.origin_chat_id && !truthy(p.deliver) && !truthy(p.channel) && !truthy(p.to) && !truthy(p.channel_meta); }
export function automationBindingRevision(job: AutomationJob): string { const { state: _state, ...value } = job; return createHash('sha256').update(automationJson(value, true, true)).digest('hex'); }
export function encodeAutomationJob(job: AutomationJob): ConfigObject { const p = job.payload, s = job.state, camel = (value: Record<string, Json>): ConfigObject => Object.fromEntries(Object.entries(value).map(([key, value]) => [key.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase()), value])); return { id: job.id, name: job.name, enabled: job.enabled, schedule: camel(job.schedule), payload: camel(p), state: { ...camel({ next_run_at_ms: s.next_run_at_ms, last_run_at_ms: s.last_run_at_ms, last_status: s.last_status, last_error: s.last_error }), runHistory: s.run_history.map(item => camel(item)) }, createdAtMs: job.created_at_ms, updatedAtMs: job.updated_at_ms, deleteAfterRun: job.delete_after_run }; }
export function encodeAutomationTrigger(trigger: AutomationTrigger): ConfigObject { return Object.fromEntries(Object.entries(trigger).map(([key, value]) => [key.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase()), key === 'run_history' ? trigger.run_history.map(run => ({ runAtMs: run.run_at_ms, status: run.status, error: run.error, ...(run.run_id ? { runId: run.run_id, sessionKey: run.session_key } : {}) })) : value])); }

/** Source-compatible in-memory inspection of legacy delivery records; persistence happens only on explicit management. */
export function normalizeAutomationJob(job: AutomationJob, now: number): void {
  const p = job.payload, metadata = object(p.origin_metadata) ? p.origin_metadata : {}; if (Object.hasOwn(metadata, '_runtime_context_blocks')) { const { _runtime_context_blocks: _runtime, ...saved } = metadata; p.origin_metadata = saved; }
  if (p.kind === 'agent_turn' && [p.deliver, p.channel, p.to, p.channel_meta].some(truthy)) {
    if (!p.channel || !p.to) { p.deliver = false; p.channel = null; p.to = null; p.channel_meta = {}; job.enabled = false; job.state.next_run_at_ms = null; job.state.last_status = 'error'; job.state.last_error = 'legacy cron payload is missing channel/to; recreate it from a chat session'; }
    else { p.session_key ||= `${p.channel}:${p.to}`; p.origin_channel ||= p.channel; p.origin_chat_id ||= p.to; if (!truthy(p.origin_metadata)) p.origin_metadata = object(p.channel_meta) ? p.channel_meta : {}; p.deliver = false; p.channel = null; p.to = null; p.channel_meta = {}; job.updated_at_ms = Math.max(job.updated_at_ms, now); }
  }
  if (p.kind === 'agent_turn' && !boundAutomation(job) && !(!job.enabled && job.state.next_run_at_ms === null && job.state.last_status === 'error' && job.state.last_error)) { job.enabled = false; job.state.next_run_at_ms = null; job.state.last_status = 'error'; job.state.last_error = 'agent cron payload is missing bound session delivery context; recreate it from a chat session'; job.updated_at_ms = Math.max(job.updated_at_ms, now); }
}
