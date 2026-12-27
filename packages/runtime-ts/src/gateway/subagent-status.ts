import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { parseObject } from '../session/records.ts';

export const activeSubagentStates = new Set(['queued', 'running', 'stopping']);
const states = new Set([...activeSubagentStates, 'done', 'incomplete', 'error', 'cancelled', 'interrupted']);
export const isSubagentId = (id: string): boolean => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
export const subagentKey = (id: string): string => 'subagent:' + id;
export type SubagentOwner = { key: string; generation: string; durable: boolean; logContent: boolean; turnId: string | null };
export type SubagentReceipt = 'accepted' | 'delivered' | 'undelivered';
export type SubagentStatus = {
  task_id: string; revision: number; origin_message_id: null; origin_turn_id: string | null; created_at: number;
  completed_at: number | null; label: string; task_description: string; state: string; phase: string;
  elapsed_seconds: number; iteration: number; tool_events: { name: string; status: string }[];
  usage: ConfigObject | null; receipts: Record<string, SubagentReceipt>; result: string | null; partial: boolean;
  stop_reason: string | null; error: string | null;
};
export function taskSnapshot(metadata: ConfigObject, id: string): SubagentStatus | null {
  const value = metadata.subagent_task;
  if (metadata.session_type !== 'subagent' || !object(value) || value.task_id !== id ||
      typeof value.state !== 'string' || !states.has(value.state) || typeof value.label !== 'string' ||
      typeof value.task_description !== 'string' || typeof value.phase !== 'string' ||
      typeof value.created_at !== 'number' || !Number.isFinite(value.created_at) ||
      typeof value.elapsed_seconds !== 'number' || !Number.isFinite(value.elapsed_seconds)) return null;
  return {
    task_id: id, revision: Number.isSafeInteger(value.revision) ? Number(value.revision) : 0,
    origin_message_id: null, origin_turn_id: typeof value.origin_turn_id === 'string' ? value.origin_turn_id : null,
    created_at: value.created_at, completed_at: typeof value.completed_at === 'number' && Number.isFinite(value.completed_at) ? value.completed_at : null,
    label: value.label, task_description: value.task_description, state: value.state, phase: value.phase,
    elapsed_seconds: value.elapsed_seconds, iteration: Number.isSafeInteger(value.iteration) ? Number(value.iteration) : 0,
    tool_events: Array.isArray(value.tool_events) ? value.tool_events.flatMap(event => object(event) &&
      typeof event.name === 'string' && typeof event.status === 'string' ? [{ name: event.name, status: event.status }] : []) : [],
    usage: object(value.usage) ? Object.fromEntries(Object.entries(value.usage).filter(([, item]) => item === null || typeof item === 'number' || typeof item === 'string')) : null,
    receipts: object(value.receipts) ? Object.fromEntries(Object.entries(value.receipts).filter(([, receipt]) =>
      receipt === 'accepted' || receipt === 'delivered' || receipt === 'undelivered')) as Record<string, SubagentReceipt> : {},
    result: typeof value.result === 'string' ? value.result : null, partial: value.partial === true,
    stop_reason: typeof value.stop_reason === 'string' ? value.stop_reason : null,
    error: typeof value.error === 'string' ? value.error : null,
  };
}
export function taskRow(row: { key?: unknown; metadata?: unknown }): { id: string; metadata: ConfigObject; status: SubagentStatus } | null {
  if (typeof row.key !== 'string' || !row.key.startsWith('subagent:') || !isSubagentId(row.key.slice(9))) return null;
  const id = row.key.slice(9), metadata = parseObject(row.metadata), status = taskSnapshot(metadata, id);
  return status ? { id, metadata, status } : null;
}
