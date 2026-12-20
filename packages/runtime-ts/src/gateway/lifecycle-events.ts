import type { EventMap } from '../bus/events.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
/** Retry deadlines in the TS runner are epoch milliseconds; the public wire carries seconds remaining. */
export function retryStatusFrame(event: EventMap['retry_status'], turn: string): ConfigObject {
  return { event: 'retry_status', turn_id: turn, state: event.state, attempt: event.attempt, error_kind: event.errorKind, ...(event.maxAttempts === null ? {} : { max_attempts: event.maxAttempts }), ...(event.nextRetryAt == null ? {} : { retry_after_s: Math.max(0, (event.nextRetryAt - Date.now()) / 1000) }) };
}
/** A display snapshot of persisted goal metadata; this adapter never runs a sustained goal. */
export function goalState(metadata: ConfigObject | null): ConfigObject {
  const goal = metadata?.goal_state;
  if (!object(goal) || !['active', 'blocked'].includes(String(goal.status))) return { active: false };
  const result: ConfigObject = { active: goal.status === 'active', status: goal.status };
  for (const name of ['ui_summary', 'objective', 'recap']) if (typeof goal[name] === 'string' && goal[name].trim()) result[name] = goal[name].trim();
  return result;
}

export type GatewayRunningTurn = Readonly<{ generation: string; turn: string; startedAt: number }>;
export type GatewayRunningTurnReader = (key: string, generation: string) => GatewayRunningTurn | null;
