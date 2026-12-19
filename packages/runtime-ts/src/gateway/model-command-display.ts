import { addSessionMessage } from '../session/records.ts';
import type { SessionRecord } from '../session/records.ts';
import type { SessionState } from '../session/state.ts';
import { HistoryFact } from '../session/history.ts';
import { sessionModelSelectionMetadata, SESSION_MODEL_KEYS } from '../session/model-selection.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { PreparedModelCommand } from './model-command.ts';
/** Commit the selected model and the session policy's permitted command exchange/history. */
export async function commitModelCommand(state: SessionState, session: SessionRecord, prepared: PreparedModelCommand, content: string, turn: string, signal: AbortSignal, options: { recordExchange?: boolean; sessionMentions?: readonly ConfigObject[] } = {}): Promise<{ reply: ConfigObject; end: ConfigObject }> {
  signal.throwIfAborted();
  if (prepared.selection) { for (const key of SESSION_MODEL_KEYS) delete session.metadata[key]; Object.assign(session.metadata, sessionModelSelectionMetadata(prepared.selection)); }
  const mentionMetadata: ConfigObject = options.sessionMentions?.length ? { session_mentions: structuredClone([...options.sessionMentions]) } : {};
  const exchange = options.recordExchange !== false && session.policy.persist;
  if (exchange) { addSessionMessage(session, 'user', content, { _command: true, ...mentionMetadata, _meta: { input_id: `user:${turn}`, webui_turn_id: turn } }); addSessionMessage(session, 'assistant', prepared.text, { _command: true }); }
  const sequence = exchange ? 2 : 1, created = Date.now(), answer = { text: prepared.text, side_channel: true, response_input_ids: [`user:${turn}`] }, completion = { outcome: 'completed' };
  const facts = exchange ? [new HistoryFact('input', { text: content, input_id: `user:${turn}`, ...mentionMetadata }, { turnId: turn, phase: 'user', sequence: 1, createdAtMs: created }), new HistoryFact('answer', answer, { turnId: turn, phase: 'answer', sequence, createdAtMs: created }), new HistoryFact('completion', completion, { turnId: turn, phase: 'complete', sequence: sequence + 1, createdAtMs: created })] : [];
  if (exchange || prepared.selection) await state.commitCommand(session, facts, signal);
  return { reply: { event: 'message', ...answer, turn_id: turn, turn_phase: 'answer', turn_seq: sequence, ...(prepared.event.switchedPreset === undefined || prepared.event.switchedPreset === null ? {} : { command_result: { command: '/model', switched_preset: prepared.event.switchedPreset } }) }, end: { event: 'turn_end', ...completion, turn_id: turn, turn_phase: 'complete', turn_seq: sequence + 1 } };
}
