import { addSessionMessage } from '../session/records.ts';
import type { SessionRecord } from '../session/records.ts';
import type { SessionState } from '../session/state.ts';
import { HistoryFact } from '../session/history.ts';
import { sessionModelSelectionMetadata, SESSION_MODEL_KEYS } from '../session/model-selection.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { AgentEvent } from '../bus/index.ts';
import type { SessionModelSelection } from '../session/model-selection.ts';
export type PreparedCommand = Readonly<{ event: Extract<AgentEvent, { kind: 'command_result' }>; text: string; selection: SessionModelSelection | null }>;
/** Commit an optional model choice and the session policy's permitted command exchange/history. */
export async function commitCommandDisplay(state: SessionState, session: SessionRecord, prepared: PreparedCommand, content: string, turn: string, signal: AbortSignal, options: { recordExchange?: boolean; sessionMentions?: readonly ConfigObject[]; inputRecorded?: boolean; canonicalContent?: string; canonicalMedia?: readonly string[] } = {}): Promise<{ reply: ConfigObject; end: ConfigObject }> {
  signal.throwIfAborted();
  if (prepared.selection) { for (const key of SESSION_MODEL_KEYS) delete session.metadata[key]; Object.assign(session.metadata, sessionModelSelectionMetadata(prepared.selection)); }
  const mentionMetadata: ConfigObject = options.sessionMentions?.length ? { session_mentions: structuredClone([...options.sessionMentions]) } : {};
  const exchange = options.recordExchange !== false && session.policy.persist;
  if (exchange) { addSessionMessage(session, 'user', options.canonicalContent ?? content, { ...(options.canonicalMedia?.length ? { media: [...options.canonicalMedia] } : {}), _command: true, ...mentionMetadata, _meta: { input_id: `user:${turn}`, webui_turn_id: turn } }); addSessionMessage(session, 'assistant', prepared.text, { _command: true }); }
  const sequence = exchange ? 2 : 1, created = Date.now(), answer = { text: prepared.text, side_channel: true, ...(prepared.event.command === '/help' ? { render_as: 'text' } : {}), response_input_ids: [`user:${turn}`] }, completion = { outcome: 'completed' };
  const facts = exchange ? [...(options.inputRecorded ? [] : [new HistoryFact('input', { text: content, input_id: `user:${turn}`, ...mentionMetadata }, { turnId: turn, phase: 'user', sequence: 1, createdAtMs: created })]), new HistoryFact('answer', answer, { turnId: turn, phase: 'answer', sequence, createdAtMs: created }), new HistoryFact('completion', completion, { turnId: turn, phase: 'complete', sequence: sequence + 1, createdAtMs: created })] : [];
  if (exchange || prepared.selection) await state.commitCommand(session, facts, signal);
  return { reply: { event: 'message', ...answer, turn_id: turn, turn_phase: 'answer', turn_seq: sequence, ...(prepared.event.switchedPreset === undefined || prepared.event.switchedPreset === null ? {} : { command_result: { command: prepared.event.command, switched_preset: prepared.event.switchedPreset } }) }, end: { event: 'turn_end', ...completion, turn_id: turn, turn_phase: 'complete', turn_seq: sequence + 1 } };
}

/** Priority controls have display-only input/answer facts, no model exchange or completion. */
export async function commitStatusDisplay(state: SessionState, session: SessionRecord, prepared: PreparedCommand, content: string, turn: string, signal: AbortSignal, sessionMentions: readonly ConfigObject[] = [], inputRecorded = false, recordDisplay = true): Promise<ConfigObject> {
  signal.throwIfAborted();
  const created = Date.now(), answer = { text: prepared.text, side_channel: true, ...(prepared.event.command === '/help' ? { render_as: 'text' } : {}) }, sequence = session.policy.persist && recordDisplay ? 2 : 1;
  if (!recordDisplay && prepared.selection) await state.mutateMetadata(session.key, metadata => { for (const key of SESSION_MODEL_KEYS) delete metadata[key]; Object.assign(metadata, sessionModelSelectionMetadata(prepared.selection!)); }, { expectedGeneration: session.generation, signal });
  if (session.policy.persist && recordDisplay) {
    const facts = [...(inputRecorded ? [] : [new HistoryFact('input', { text: content, input_id: `user:${turn}`, ...(sessionMentions.length ? { session_mentions: structuredClone([...sessionMentions]) } : {}) }, { turnId: turn, phase: 'user', sequence: 1, createdAtMs: created })]), new HistoryFact('answer', answer, { turnId: turn, phase: 'answer', sequence, createdAtMs: created })];
    if (session.metadata._webui_preset_draft || prepared.selection) await state.appendHistoryAndMutateMetadata(session.key, facts, metadata => { delete metadata._webui_preset_draft; if (prepared.selection) { for (const key of SESSION_MODEL_KEYS) delete metadata[key]; Object.assign(metadata, sessionModelSelectionMetadata(prepared.selection)); } }, session.generation, { signal });
    else await state.appendHistory(session.key, facts, session.generation, { signal });
  }
  signal.throwIfAborted();
  return { event: 'message', ...answer, turn_id: turn, turn_phase: 'answer', turn_seq: sequence, ...(prepared.event.switchedPreset == null ? {} : { command_result: { command: prepared.event.command, switched_preset: prepared.event.switchedPreset } }) };
}
