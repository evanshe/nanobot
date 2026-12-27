import { EventSink, NO_EVENTS } from '../bus/index.ts';
import type { AgentEvent } from '../bus/index.ts';
import type { ChatCallbacks, ChatRequest, ChatResponse } from '../provider/chat.ts';
import type { ChatUsage } from '../provider/values.ts';
import { chatFailure, ChatTransportError } from '../provider/errors.ts';
import { containsImageInput, replaceReplayedImages, unsupportedImageResponse } from '../provider/image-input.ts';
import { AgentContextGovernor } from './governor.ts';
import { agentErrorKind, RetryingAgentModel } from './retry.ts';
import type { AgentRetryOptions } from './retry.ts';
import type { AgentModel } from './runner.ts';
const authKinds = ['oauth_auth_required', 'authentication', 'auth', 'permission'];
const authTokens = ['authentication_error', 'authentication error', 'invalid_api_key', 'invalid api key', 'incorrect_api_key', 'incorrect api key', 'expired_api_key', 'expired api key', 'invalid credential', 'expired credential', 'credential has expired', 'credentials have expired', 'invalid_token', 'invalid token', 'expired_token', 'expired token', 'unauthorized', 'permission_denied', 'permission denied', 'access_denied', 'account_deactivated', 'organization_deactivated', 'not logged in'];
const nonFallback = ['content_filter', 'refusal', 'context_length', 'invalid_request'];
const fallbackKinds = ['timeout', 'connection', 'server_error', 'rate_limit', 'overloaded'];
const fallbackTokens = ['rate_limit', 'rate limit', 'too_many_requests', 'too many requests', 'overloaded', 'server_error', 'server error', 'temporarily unavailable', 'timeout', 'timed out', 'connection', 'empty', 'insufficient_quota', 'insufficient quota', 'quota_exceeded', 'quota exceeded', 'quota_exhausted', 'quota exhausted', 'billing_hard_limit', 'insufficient_balance', 'balance', 'out of credits'];
export function shouldFallback(response: ChatResponse): boolean {
  if (agentErrorKind({ ...response, error_kind: null, primary_error_kind: undefined }) === 'billing') return true;
  const status = response.error_status_code, kind = (response.error_kind ?? '').toLowerCase(), code = (response.error_code ?? '').toLowerCase(), type = (response.error_type ?? '').toLowerCase(), text = (response.content ?? '').toLowerCase(), structured = [kind, type, code];
  if (status === 401 || [400, 403].includes(status ?? 0) && ['invalid_grant', 'invalid_token', 'token_revoked', 'refresh_token_expired', 'refresh_token_reused', 'refresh_token_invalidated'].includes(code)) return true;
  if (authKinds.includes(kind) || structured.some(value => authTokens.some(token => value.includes(token)))) return true;
  if (nonFallback.includes(kind) || structured.some(value => nonFallback.some(token => value.includes(token)))) return false;
  if (status === 401 || status === 403 || authTokens.some(token => text.includes(token))) return true;
  if (response.error_should_retry === false || [400, 404, 422].includes(status ?? 0)) return false;
  if (response.error_should_retry === true || status !== undefined && status !== null && ([408, 409, 429].includes(status) || status >= 500 && status <= 599) || fallbackKinds.includes(kind)) return true;
  return [...structured, text].some(value => fallbackTokens.some(token => value.includes(token)));
}
export type FallbackCandidate = Readonly<{ model: AgentModel; provider: string; modelName: string; preset: string; maxTokens: number; temperature: number; contextWindowTokens: number; reasoningEffort?: string; supportsImages?: boolean }>;
type FallbackRunOptions = AgentRetryOptions & { onFallbackSelected?: (model: string, signal: AbortSignal) => Promise<void> };
type Terminal = { status?: Extract<AgentEvent, { kind: 'retry_status' }>; message?: Extract<AgentEvent, { kind: 'retry_wait' }> };
function mergeUsage(left: ChatUsage | null, right: ChatUsage): ChatUsage {
  if (!left) return { ...right };
  const nullable = (a: number | null, b: number | null) => a === null || b === null ? null : a + b;
  return { ...right, input_tokens: left.input_tokens + right.input_tokens, output_tokens: left.output_tokens + right.output_tokens, total_tokens: left.total_tokens + right.total_tokens, cache_read_tokens: nullable(left.cache_read_tokens, right.cache_read_tokens), cache_write_tokens: nullable(left.cache_write_tokens, right.cache_write_tokens), reported_tokens: left.reported_tokens + right.reported_tokens, estimated_tokens: left.estimated_tokens + right.estimated_tokens, generation_ms: left.generation_ms + right.generation_ms, measured_output_tokens: left.measured_output_tokens + right.measured_output_tokens, ttft_ms: left.ttft_ms + right.ttft_ms, timed_requests: left.timed_requests + right.timed_requests, request_count: left.request_count + right.request_count };
}
/** Owns one validated provider chain and its primary circuit; event/retry state belongs to each call. */
export class FallbackAgentModel implements AgentModel {
  readonly #candidates: readonly FallbackCandidate[]; readonly #clock: () => number; readonly #attributeSources: boolean; readonly contextWindowTokens: number;
  #failures = 0; #trippedAt: number | null = null;
  constructor(candidates: readonly FallbackCandidate[], options: { clock?: () => number; attributeSources?: boolean } = {}) {
    if (candidates.length < 1 || candidates.length > 32) throw new RangeError('A model chain requires one to thirty-two candidates');
    for (const candidate of candidates) if (!Number.isSafeInteger(candidate.contextWindowTokens) || candidate.contextWindowTokens <= 0 || !Number.isSafeInteger(candidate.maxTokens) || candidate.maxTokens <= 0) throw new RangeError('Invalid fallback generation budget');
    this.#candidates = Object.freeze(candidates.map(candidate => Object.freeze({ ...candidate }))); this.#attributeSources = options.attributeSources === true; this.#clock = options.clock ?? (() => performance.now()); this.contextWindowTokens = Math.min(...candidates.map(candidate => candidate.contextWindowTokens));
  }
  withRetry(options: FallbackRunOptions = {}): AgentModel { return { chatStream: (request, callbacks, signal) => options.mode === 'persistent' ? this.#persistent(request, callbacks ?? {}, signal ?? new AbortController().signal, options) : this.#run(request, callbacks ?? {}, signal ?? new AbortController().signal, options) }; }
  async #persistent(request: ChatRequest, callbacks: ChatCallbacks, signal: AbortSignal, options: FallbackRunOptions): Promise<ChatResponse> {
    let attempts = 0, usage: ChatUsage | null = null;
    const model: AgentModel = { chatStream: async (wire, deltas, abort) => { const response = await this.#run(wire, deltas ?? {}, abort ?? signal, { ...options, mode: 'standard', terminalEvents: false }); attempts += response.request_count ?? 0; if (response.usage) usage = mergeUsage(usage, response.usage); return response; } };
    const recover = callbacks.onStreamRecover ?? options.onStreamRecover;
    const response = await new RetryingAgentModel(model, { ...options, mode: 'persistent', ...(recover ? { onStreamRecover: async () => { await recover(); } } : {}) }).chatStream(request, callbacks, signal);
    const aggregate = usage as ChatUsage | null;
    return { ...response, request_count: attempts, usage: aggregate ? { ...aggregate, request_count: attempts, context_tokens: response.usage?.context_tokens ?? aggregate.context_tokens } : null };
  }
  chatStream(request: ChatRequest, callbacks: ChatCallbacks = {}, signal = new AbortController().signal): Promise<ChatResponse> { return this.#run(request, callbacks, signal, {}); }
  async #run(request: ChatRequest, callbacks: ChatCallbacks, signal: AbortSignal, options: FallbackRunOptions & { terminalEvents?: boolean }): Promise<ChatResponse> {
    const events = options.events ?? NO_EVENTS; let streamed = false, suppressContent = false, attempts = 0, usage: ChatUsage | null = null, last: ChatResponse | null = null, primaryTerminal: Terminal = {}, lastTerminal: Terminal = {}; let primaryAttempted = false, primaryErrorKind: string | null = null;
    const recover = callbacks.onStreamRecover ?? options.onStreamRecover;
    const resetStream = async () => { streamed = false; if (recover) await recover(); else suppressContent = true; };
    const emitTerminal = async (terminal: Terminal) => { if (options.terminalEvents === false) return; if (terminal.message) await events.emit(terminal.message, signal); if (terminal.status) await events.emit(terminal.status, signal); };
    const finish = (response: ChatResponse): ChatResponse => ({ ...response, request_count: attempts, usage: usage ? { ...usage, request_count: attempts, context_tokens: response.usage?.context_tokens ?? usage.context_tokens } : null });
    const textMessages = replaceReplayedImages(request.messages), freshImages = containsImageInput(textMessages);
    for (const [index, candidate] of this.#candidates.entries()) {
      signal.throwIfAborted();
      const supportsImages = candidate.supportsImages !== false, messages = supportsImages ? request.messages : textMessages;
      if (index > 0 && freshImages && !supportsImages) continue;
      if (index === 0 && !supportsImages && containsImageInput(messages)) { last = unsupportedImageResponse(); continue; }
      if (this.#candidates.length > 1 && index === 0 && this.#failures >= 3 && this.#trippedAt !== null && this.#clock() - this.#trippedAt < 60000) continue;
      if (index > 0 && streamed) { if (last?.error_kind === 'timeout') await resetStream(); else break; }
      if (index > 0 && lastTerminal.status) await events.emit({ ...lastTerminal.status, state: 'cleared', nextRetryAt: null }, signal);
      const terminal: Terminal = {}; lastTerminal = terminal; if (index === 0) { primaryAttempted = true; primaryTerminal = terminal; }
      const candidateEvents = new EventSink(async (event, abort) => {
        if (event.kind === 'retry_status' && event.state === 'exhausted') terminal.status = event;
        else if (event.kind === 'retry_wait' && event.content.endsWith('attempts, giving up.')) terminal.message = event;
        else await events.emit(event, abort);
      });
      const counted: AgentModel = { chatStream: async (wire, deltas, abort) => {
        signal.throwIfAborted(); const source = candidate.preset ? { provider: candidate.provider, model: candidate.modelName, preset: candidate.preset, fallback: index > 0 } : null; let attributed = false;
        if (this.#attributeSources) await events.emit({ kind: 'response_source', source: null }, signal);
        signal.throwIfAborted(); attempts++; const response = await candidate.model.chatStream(wire, { ...deltas, ...(this.#attributeSources && deltas?.onContentDelta ? { onContentDelta: async (content: string, active: AbortSignal) => { if (content && !attributed) { await events.emit({ kind: 'response_source', source }, active); attributed = true; } await deltas.onContentDelta!(content, active); } } : {}) }, abort);
        attempts += Math.max(0, (response.request_count ?? 1) - 1);
        if (response.usage) usage = mergeUsage(usage, response.usage);
        if (this.#attributeSources) await events.emit({ kind: 'response_source', source: response.finish_reason !== 'error' && response.content ? source : null, content: response.finish_reason !== 'error' ? response.content : null }, signal);
        return response;
      } };
      const model = new RetryingAgentModel(counted, { ...options, mode: 'standard', events: candidateEvents, ...(recover ? { onStreamRecover: resetStream } : {}) });
      const wire: ChatRequest = { ...structuredClone(request), messages: structuredClone([...messages]), model: candidate.modelName, max_tokens: candidate.maxTokens, temperature: candidate.temperature, ...(request.contextWindowTokens ? { contextWindowTokens: candidate.contextWindowTokens } : {}) }; delete wire.reasoning_effort; if (candidate.reasoningEffort !== undefined) wire.reasoning_effort = candidate.reasoningEffort;
      try { new AgentContextGovernor(wire.messages, { contextWindowTokens: candidate.contextWindowTokens, maxTokens: candidate.maxTokens, maxToolResultChars: 65536 }).ensureFits([...wire.messages], wire.tools ?? []); }
      catch (error) { last = chatFailure(new ChatTransportError(error instanceof Error ? error.message : String(error), { kind: 'context_length', shouldRetry: false })); if (index === 0) return finish(last); continue; }
      last = await model.chatStream(wire, { ...callbacks, ...(callbacks.onContentDelta ? { onContentDelta: async (content: string, abort: AbortSignal) => { if (content) streamed = true; if (!suppressContent) await callbacks.onContentDelta!(content, abort); } } : {}) }, signal); signal.throwIfAborted(); if (index) last = { ...last, is_fallback: true };
      if (last.finish_reason !== 'error') {
        if (index === 0) { this.#failures = 0; this.#trippedAt = null; }
        else if (!this.#attributeSources) { try { await events.emit({ kind: 'response_source', source: { provider: candidate.provider, model: candidate.modelName, preset: candidate.preset, fallback: true } }, signal); } catch (error) { signal.throwIfAborted(); console.warn('Could not notify fallback model selection'); } }
        if (index && options.onFallbackSelected) { try { await options.onFallbackSelected(candidate.modelName, signal); } catch (error) { signal.throwIfAborted(); console.warn('Could not notify fallback model selection'); } }
        return finish({ ...last, ...(index ? { is_fallback: true } : {}) });
      }
      if (index === 0) {
        if (streamed && last.error_kind !== 'timeout' || !shouldFallback(last)) { await emitTerminal(primaryTerminal); return finish(last); }
        primaryErrorKind = agentErrorKind(last); this.#failures++; if (this.#failures >= 3) this.#trippedAt = this.#clock();
      }
    }
    await emitTerminal(primaryAttempted ? primaryTerminal : lastTerminal);
    const result = last ?? chatFailure(new ChatTransportError('Primary model circuit is temporarily open', { kind: 'connection', shouldRetry: true }));
    return finish({ ...result, ...(primaryErrorKind === null ? {} : { primary_error_kind: primaryErrorKind }) });
  }
}
