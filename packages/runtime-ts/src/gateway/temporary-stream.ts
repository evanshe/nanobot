import { retryStatusFrame } from './lifecycle-events.ts';
import type { OutboundMessage } from '../bus/index.ts';
import type { AgentRuntime } from '../agent/loop.ts';
import type { ChatPeer } from './chat.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { GatewayResponseSources } from './response-sources.ts';
import { gatewayUsage } from './usage.ts';
import { turnModelFrame } from './model-events.ts';
import { projectToolValue } from './tool-events.ts';
/** Owner-only display state. It never writes facts, files or logs. */
export class TemporaryDisplayStream {
  readonly #chat: string; readonly #turn: string; readonly #peer: ChatPeer; readonly #active: () => boolean;
  readonly #sources = new GatewayResponseSources(); #segment = 0;
  #inputIds: readonly string[];
  #sequence = 1; #answer = ''; #reasoning = ''; #answerStart: number | null = null; #reasoningStart: number | null = null; #ended = false; #finished = false;
  constructor(chat: string, turn: string, peer: ChatPeer, active: () => boolean) { this.#inputIds = [`user:${turn}`]; this.#chat = chat; this.#turn = turn; this.#peer = peer; this.#active = active; }
  #emit(frame: ConfigObject, phase: string): void { if (phase === 'answer') frame = { ...frame, response_input_ids: [...this.#inputIds] }; if (frame.event === 'delta' || frame.event === 'stream_end') frame = { ...frame, stream_id: `${this.#turn}:${this.#segment}`, ...this.#sources.metadata() }; if (this.#active()) this.#peer.send({ ...frame, chat_id: this.#chat, turn_id: this.#turn, turn_phase: phase, turn_seq: ++this.#sequence, created_at_ms: Date.now() }); }
  #endReasoning(): void { if (this.#reasoningStart === null) return; this.#emit({ event: 'reasoning_end', text: this.#reasoning, text_from_seq: this.#reasoningStart }, 'reasoning'); this.#reasoning = ''; this.#reasoningStart = null; }
  deliver(message: OutboundMessage<AgentRuntime>): void {
    const event = message.event;
    if (this.#finished || !this.#active() || message.channel !== 'websocket' || message.chatId !== this.#chat || message.metadata.webui_turn_id !== this.#turn || !event) return;
    if (event.kind === 'turn_model_updated') { const frame = turnModelFrame(event); if (frame) this.#peer.send({ ...frame, chat_id: this.#chat }); }
    else if (event.kind === 'goal_status') { if (['running', 'idle'].includes(event.status)) this.#peer.send({ event: 'goal_status', chat_id: this.#chat, turn_id: this.#turn, status: event.status, ...(event.status === 'running' && event.startedAt != null ? { started_at: event.startedAt } : {}) }); }
    else if (event.kind === 'retry_status') this.#peer.send({ ...retryStatusFrame(event, this.#turn), chat_id: this.#chat });
    else if (event.kind === 'response_source') this.#sources.update(event.source, event.content);
    else if (event.kind === 'stream_delta') { this.#sources.delta(event.content); this.#endReasoning(); this.#answerStart ??= this.#sequence + 1; this.#answer += event.content; this.#emit({ event: 'delta', text: event.content }, 'answer'); }
    else if (event.kind === 'stream_end') { this.#endReasoning(); this.#emit({ event: 'stream_end', text: event.content, text_from_seq: this.#answerStart ?? this.#sequence + 1, ...(event.resuming ? { resuming: true } : {}), ...(event.mergeNext ? { merge_next: true } : {}) }, 'answer'); this.#sources.end(event.mergeNext === true); if (!event.mergeNext) this.#segment++; this.#answer = ''; this.#answerStart = null; this.#ended = true; }
    else if (event.kind === 'progress' && event.reasoningDelta) { this.#reasoningStart ??= this.#sequence + 1; this.#reasoning += event.content; this.#emit({ event: 'reasoning_delta', text: event.content }, 'reasoning'); }
    else if (event.kind === 'progress' && event.reasoningEnd) this.#endReasoning();
    else if (event.kind === 'model_request') { if (event.phase === 'started') this.#inputIds = [...event.responseInputIds ?? []]; if (event.phase !== 'started') this.#endReasoning(); this.#emit({ event: 'model_request', request_id: event.requestId, run_id: event.runId, sequence: event.sequence, phase: event.phase, request_usage: gatewayUsage(event.requestUsage), ...(event.phase === 'started' ? { response_input_ids: [...event.responseInputIds ?? []] } : {}), ...(event.usage ? { usage: gatewayUsage(event.usage) } : {}), round_usages: (event.roundUsages ?? []).map(value => gatewayUsage(value)), ...(event.contextWindowTokens === undefined ? {} : { context_window_tokens: event.contextWindowTokens }) }, 'activity'); if (event.phase === 'started') this.#peer.send({ event: 'retry_status', chat_id: this.#chat, turn_id: this.#turn, state: 'cleared', attempt: 1, error_kind: 'unknown' }); }
    else if ((event.kind === 'file_edit' || event.kind === 'progress') && event.fileEditEvents?.length) this.#emit({ event: 'file_edit', edits: structuredClone(event.fileEditEvents) }, 'activity');
    else if (event.kind === 'progress' && event.toolEvents?.length) this.#emit({ event: 'message', text: event.content, kind: event.toolHint ? 'tool_hint' : 'progress', tool_events: projectToolValue(event.toolEvents) }, 'activity');
    else if (event.kind === 'progress' && event.content && !event.reasoning) this.#emit({ event: 'message', text: event.content, kind: 'progress' }, 'activity');
  }
  finish(text: string, outcome: string): void {
    if (this.#finished) return;
    this.#endReasoning();
    if (this.#answerStart !== null) { this.#emit({ event: 'stream_end', text: this.#answer, text_from_seq: this.#answerStart }, 'answer'); this.#ended = true; }
    if (!this.#ended && text) this.#emit({ event: 'message', text, ...this.#sources.final(text) }, 'answer');
    this.#emit({ event: 'turn_end', outcome, goal_state: { active: false } }, 'complete'); this.#finished = true;
  }
}
