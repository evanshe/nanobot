import { join } from 'node:path';
import { withFileExclusions } from '../execution/files.ts';
import { createHash, randomUUID } from 'node:crypto';
import { InboundMessage, EventSink, MessageBus, RuntimeEventPublisher, RuntimeBusyError } from '../bus/index.ts';
import type { AgentEvent, EventMap, OutboundMessage, Metadata, LLMUsage } from '../bus/index.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { newSession, SessionConflictError, localTimestamp } from '../session/records.ts';
import type { SessionRecord, SessionPolicy } from '../session/records.ts';
import { SessionState } from '../session/state.ts';
import { cloneRecoveryInbound, restoreRuntimeCheckpoint, restorePendingInterruption, discardRuntimeCheckpoint, runtimeCheckpointIsWellFormed, pendingFollowups, subagentReportId } from '../session/recovery.ts';
import { normalizeSessionMentionsMetadata } from '../session/mentions.ts';
import { ContextBuilder } from './context.ts';
import { referenceNonImageAttachments } from './media.ts';
import type { ContextOptions, RuntimeContextBlock } from './context.ts';
import { AgentRunner } from './runner.ts';
import type { AgentModel, AgentTools, AgentCheckpoint, AgentRunSpec } from './runner.ts';
import { FallbackAgentModel } from './fallback.ts';
import { RetryingAgentModel } from './retry.ts';
import type { AgentRetryOptions } from './retry.ts';
import { sessionModelHistory } from './history.ts';
import { persistAgentMessages } from './persistence.ts';
import { WorkspaceScopeResolver, buildWorkspaceScope, currentWorkspaceScope, withWorkspaceScope } from '../security/workspace.ts';
import type { WorkspaceScope } from '../security/workspace.ts';
export type AgentRuntime = Readonly<{ runtimeId: string; modelName: string; model: AgentModel; maxTokens: number; temperature: number; contextWindowTokens: number; reasoningEffort?: string; modelPreset?: string | null; providerStateEnabled?: boolean }>;
export type DirectTurnOptions = { ephemeral?: boolean; projectWorkspace?: string; signal?: AbortSignal; policy?: SessionPolicy; enableStreaming?: boolean; routeChannelEvents?: boolean; publishCompletion?: boolean; publishAcceptance?: boolean; allowInjection?: boolean; onInputAdmitted?: () => void; automationHistory?: string; onAutomationReady?: (signal: AbortSignal) => Promise<void>; subagentResultId?: string; confirmedSubagentSummary?: boolean };
export type AgentLoopOptions = {
  bus: MessageBus<AgentRuntime>; state: SessionState; context: ContextBuilder; dataDirectory: string; tools: AgentTools;
  toolsForTurn?: (session: SessionRecord, message: InboundMessage, base: AgentTools, runtime: AgentRuntime, scope: WorkspaceScope) => AgentTools;
  runtimeForSession: (session: SessionRecord, message: InboundMessage) => Promise<AgentRuntime>;
  maxIterations?: number; maxToolResultChars?: number; retry?: AgentRetryOptions;
  workspaceScopes?: WorkspaceScopeResolver;
  resolveProject?: (message: InboundMessage, session: SessionRecord) => Promise<string>;
  runtimeContext?: (message: InboundMessage, session: SessionRecord) => Promise<readonly RuntimeContextBlock[]>;
  consolidateHistory?: AgentRunSpec['consolidateHistory'];
};
function usageRecord(value: LLMUsage): ConfigObject {
  return { input_tokens: value.inputTokens, output_tokens: value.outputTokens, total_tokens: value.totalTokens, cache_read_tokens: value.cacheReadTokens, cache_write_tokens: value.cacheWriteTokens, reported_tokens: value.reportedTokens, estimated_tokens: value.estimatedTokens, source: value.reportedTokens && value.estimatedTokens ? 'mixed' : value.estimatedTokens ? 'estimated' : 'reported', generation_ms: value.generationMs, measured_output_tokens: value.measuredOutputTokens, ttft_ms: value.ttftMs, timed_requests: value.timedRequests, context_tokens: value.contextTokens, request_count: value.requestCount };
}
function inputMetadata(message: InboundMessage): ConfigObject {
  const publicId = message.metadata.webui_turn_id;
  const result: ConfigObject = { timestamp: message.timestamp.toISOString(), input_id: typeof publicId === 'string' && publicId ? `user:${publicId}` : null };
  if (typeof publicId === 'string' && publicId) result.webui_turn_id = publicId;
  const mentions = normalizeSessionMentionsMetadata(message.metadata.session_mentions); if (mentions.length) result.session_mentions = mentions;
  for (const field of ['mcp_presets', 'cli_apps']) if (Array.isArray(message.metadata[field])) result[field] = structuredClone(message.metadata[field]);
  if (message.media.length) result.media = [...message.media];
  if (Array.isArray(message.metadata.local_media_paths)) result.local_media_paths = structuredClone(message.metadata.local_media_paths);
  return result;
}
type RoutedOperationEvent = EventMap['turn_model_updated' | 'stream_delta' | 'stream_end' | 'model_request' | 'recovery_state' | 'response_source' | 'retry_status' | 'progress' | 'file_edit' | 'context_compaction' | 'retry_wait'];
function routable(event: AgentEvent, message: InboundMessage, streaming: boolean): event is RoutedOperationEvent {
  if (['stream_delta', 'stream_end'].includes(event.kind)) return streaming;
  if (['turn_model_updated', 'model_request', 'recovery_state', 'response_source', 'retry_status'].includes(event.kind)) return message.channel === 'websocket';
  return ['progress', 'file_edit', 'context_compaction', 'retry_wait'].includes(event.kind);
}
export class AgentLoopCancellation extends Error {
  readonly preserveCheckpoint: boolean;
  constructor(message: string, preserveCheckpoint: boolean) { super(message); this.name = 'AbortError'; this.preserveCheckpoint = preserveCheckpoint; }
}
const CONTINUATION = 'Continue the interrupted request from the saved conversation context. Do not repeat completed work or mention the restart unless it affects the answer.';
function recoveryFingerprint(session: SessionRecord): string { return createHash('sha256').update(JSON.stringify({ generation: session.generation, messages: session.messages, metadata: session.metadata })).digest('hex'); }
export type AgentRecoveryCandidate = { recoveryId: string; canContinue: boolean; key: string; generation: string; phase: string | null; checkpointValid: boolean; pendingInput: boolean; pendingFollowups: number; unfinishedDisplayTurn: boolean; requiresConfirmation: boolean };
type TurnOptions = DirectTurnOptions & { resume?: boolean; workspaceScope?: WorkspaceScope | null };
type InboxEntry = { options: TurnOptions; message: InboundMessage; ready: Promise<void>; started: boolean; injected: boolean; durable: boolean; injectable: boolean; rejectedScope: boolean; duplicate: boolean; signal?: AbortSignal; identity?: { id: string; generation: string } };
type SubagentResultInbox = {
  generation: string;
  pending: Map<string, { row: ConfigObject; receipt: Promise<boolean>; settle: (accepted: boolean) => void }>;
  accepted: Set<string>;
};
function subagentResultRow(taskId: string, content: string): ConfigObject {
  return { role: 'system', content, injected_event: 'subagent_result', subagent_task_id: taskId, _hidden_history: { kind: 'subagent_result' } };
}
export class AgentLoop {
  readonly #options: AgentLoopOptions; readonly #workspaceScopes: WorkspaceScopeResolver; readonly #publisher: RuntimeEventPublisher<AgentRuntime>;
  readonly #inboxes = new Map<string, InboxEntry[]>();
  readonly #subagentResults = new Map<string, SubagentResultInbox>();
  readonly #deliveries = new Set<Promise<void>>(); #intake: AbortController | null = null; #intakeDone: Promise<void> | null = null;
  readonly #tails = new Map<string, Promise<unknown>>(); readonly #pending = new Set<Promise<unknown>>();
  readonly #acceptedGenerations = new WeakMap<AbortController, string>();
  readonly #tickets = new Map<string, { id: string; fingerprint: string }>(); readonly #activeResume = new Map<string, { controller: AbortController; generation: string }>();
  readonly #jobs = new Map<string, Set<{ controller: AbortController; task: Promise<unknown> }>>(); readonly #controlling = new Set<string>(); #closed = false;
  constructor(options: AgentLoopOptions) { this.#options = { ...options }; this.#workspaceScopes = options.workspaceScopes ?? new WorkspaceScopeResolver({ defaultWorkspace: options.context.workspace, defaultRestrictToWorkspace: true }); this.#publisher = new RuntimeEventPublisher(options.bus); }
  #serial<T>(key: string, operation: (controller: AbortController) => Promise<T>, signal?: AbortSignal, accept?: (controller: AbortController) => Promise<unknown>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error('Agent loop is closed'));
    if (this.#controlling.has(key)) return Promise.reject(new RuntimeBusyError('Session control is active'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const release = this.#options.bus.admission.activity(), previous = this.#tails.get(key) ?? Promise.resolve(), controller = new AbortController();
    const abort = () => controller.abort(signal!.reason); signal?.addEventListener('abort', abort, { once: true });
    const jobs = this.#jobs.get(key) ?? new Set<{ controller: AbortController; task: Promise<unknown> }>(); this.#jobs.set(key, jobs);
    const accepted = accept ? Promise.resolve().then(() => accept(controller)) : Promise.resolve(); void accepted.catch(() => {});
    const task = previous.catch(() => {}).then(async () => { await accepted; controller.signal.throwIfAborted(); return operation(controller); }).finally(() => {
      signal?.removeEventListener('abort', abort); release(); this.#pending.delete(task); jobs.delete(job); if (!jobs.size) this.#jobs.delete(key); if (this.#tails.get(key) === task) this.#tails.delete(key);
    });
    const job = { controller, task }; jobs.add(job); this.#tails.set(key, task); this.#pending.add(task); void task.catch(() => {}); return task;
  }
  maintenance(): () => void {
    return this.#options.bus.admission.pauseIfIdle(() => this.#pending.size > 0 || this.#deliveries.size > 0);
  }
  async drain(): Promise<void> { while (this.#pending.size || this.#deliveries.size) await Promise.allSettled([...this.#pending, ...this.#deliveries]); }
  async run(options: { signal?: AbortSignal; onTurnError?: (error: unknown, message: InboundMessage) => void | Promise<void> } = {}): Promise<void> {
    if (this.#closed) throw new Error('Agent loop is closed');
    if (this.#intake) throw new RuntimeBusyError('Agent loop intake is already running');
    const controller = new AbortController(), abort = () => controller.abort(options.signal!.reason); this.#intake = controller;
    let finishIntake!: () => void; const intakeDone = new Promise<void>(resolve => { finishIntake = resolve; }); this.#intakeDone = intakeDone;
    options.signal?.addEventListener('abort', abort, { once: true }); if (options.signal?.aborted) abort();
    try {
      while (!controller.signal.aborted) {
        try {
          await this.#options.bus.consumeInbound(controller.signal, claim => {
            // Register the next owner before dequeue completes, so same-tick
            // close cannot overtake this accepted claim or its error cleanup.
            const message = claim.message;
            const delivery = this.processMessage(message, { allowInjection: true }).then(async result => { if (result) await this.#options.bus.publishOutbound(result); }).catch(async error => {
              if (options.onTurnError) await options.onTurnError(error, message);
              else if (!(error instanceof Error && error.name === 'AbortError')) console.error('Agent turn failed', error);
            }).finally(() => { claim.release(); this.#deliveries.delete(delivery); });
            this.#deliveries.add(delivery); void delivery.catch(() => {}); return undefined;
          });
        } catch (error) { if (controller.signal.aborted) break; throw error; }
      }
    } finally {
      options.signal?.removeEventListener('abort', abort); this.#intake = null;
      try { await this.drain(); } finally { finishIntake(); if (this.#intakeDone === intakeDone) this.#intakeDone = null; }
    }
  }
  async close(options: { cancel?: boolean; preserveInflight?: boolean } = {}): Promise<void> {
    const intakeDone = this.#intakeDone;
    this.#closed = true; this.#intake?.abort(new AgentLoopCancellation('Agent loop intake closed', true));
    if (options.cancel !== false) for (const jobs of this.#jobs.values()) for (const job of jobs) job.controller.abort(new AgentLoopCancellation('Agent loop shutdown', options.preserveInflight !== false));
    await intakeDone; await this.drain();
  }
  stopSession(key: string, options: { expectedGeneration?: string } = {}): Promise<number> {
    const task = this.#stopSession(key, options); this.#pending.add(task);
    const finished = () => this.#pending.delete(task); void task.then(finished, finished); return task;
  }
  async #stopSession(key: string, options: { expectedGeneration?: string }): Promise<number> {
    if (this.#closed) throw new Error('Agent loop is closed');
    if (this.#controlling.has(key)) throw new RuntimeBusyError('Session control is active');
    const release = this.#options.bus.admission.activity(); this.#controlling.add(key);
    try {
      const jobs = [...this.#jobs.get(key) ?? []];
      const admitted = new Set(jobs.map(job => this.#acceptedGenerations.get(job.controller)).filter((value): value is string => value !== undefined));
      const captured = options.expectedGeneration ?? (admitted.size === 1 ? [...admitted][0] : undefined);
      // An active job already has an owner-issued generation, so ordinary stop
      // can cancel it synchronously without waiting behind storage I/O.
      const originalHeader = captured === undefined ? this.#options.state.readHeader(key) : null;
      if (options.expectedGeneration !== undefined && (await this.#options.state.readHeader(key))?.generation !== options.expectedGeneration) return 0;
      for (const job of jobs) job.controller.abort(new AgentLoopCancellation('Session stopped', false));
      const original = await originalHeader;
      // Accepted journal callbacks may not have reached the owner yet when a
      // synchronous caller immediately stops. Drain them before taking the ID
      // snapshot; the control guard prevents new loop admission meanwhile.
      await Promise.allSettled(jobs.map(job => job.task));
      const acceptedGenerations = new Set(jobs.map(job => this.#acceptedGenerations.get(job.controller)).filter((value): value is string => value !== undefined));
      const generation = captured ?? original?.generation ?? (acceptedGenerations.size === 1 ? [...acceptedGenerations][0] : undefined);
      const before = await this.#options.state.readHeader(key);
      if (generation !== undefined && before?.generation === generation) {
        const ids = pendingFollowups(before).map(message => message.metadata._recovery_followup_id).filter((id): id is string => typeof id === 'string');
        if (ids.length) try { await this.#options.state.acknowledgeFollowups(key, ids, undefined, generation); }
        catch (error) { if (!(error instanceof SessionConflictError)) throw error; }
      }
      return jobs.length;
    } finally { this.#controlling.delete(key); release(); }
  }
  restoreSession(key: string, options: { expectedGeneration?: string; signal?: AbortSignal } = {}): Promise<boolean> {
    return this.#serial(key, async controller => {
      const session = await this.#options.state.read(key); controller.signal.throwIfAborted(); if (!session) return false;
      if (options.expectedGeneration !== undefined && session.generation !== options.expectedGeneration) throw new SessionConflictError('Recovery belongs to a replaced session');
      const checkpoint = session.metadata.runtime_checkpoint;
      let changed = false;
      if (object(checkpoint) && !runtimeCheckpointIsWellFormed(checkpoint)) changed = discardRuntimeCheckpoint(session);
      else changed = restoreRuntimeCheckpoint(session);
      changed = restorePendingInterruption(session) || changed;
      if (changed) await this.#options.state.restoreInterruption(session);
      return changed;
    }, options.signal);
  }
  async scanRecovery(prefix = ''): Promise<AgentRecoveryCandidate[]> {
    if (this.#closed) throw new Error('Agent loop is closed');
    const candidates = await this.#options.state.recoveryCandidates(prefix), result: AgentRecoveryCandidate[] = [];
    for (const [key, unfinished] of candidates) {
      if (this.#tails.has(key)) continue;
      const candidate = await this.#serial(key, async () => {
        const session = await this.#options.state.read(key); if (!session) return null;
        const checkpoint = session.metadata.runtime_checkpoint, pending = Boolean(session.metadata.pending_user_turn), followups = pendingFollowups(session).length;
        if (!object(checkpoint) && !pending && !unfinished && !followups) return null;
        const recoveryId = randomUUID(); this.#tickets.set(key, { id: recoveryId, fingerprint: recoveryFingerprint(session) });
        return { recoveryId, canContinue: object(checkpoint) ? runtimeCheckpointIsWellFormed(checkpoint) && checkpoint.phase !== 'final_response' : pending, key, generation: session.generation, phase: object(checkpoint) && typeof checkpoint.phase === 'string' ? checkpoint.phase : null, checkpointValid: object(checkpoint) && runtimeCheckpointIsWellFormed(checkpoint), pendingInput: pending, pendingFollowups: followups, unfinishedDisplayTurn: unfinished, requiresConfirmation: !(object(checkpoint) && checkpoint.phase === 'final_response' && runtimeCheckpointIsWellFormed(checkpoint)) };
      }); if (candidate) result.push(candidate);
    }
    return result;
  }
  resumeSession(key: string, options: { recoveryId: string; confirmed: boolean; expectedGeneration: string; channel?: string; chatId?: string; signal?: AbortSignal }): Promise<OutboundMessage<AgentRuntime> | null> {
    if (options.confirmed !== true) return Promise.reject(new Error('Recovery continuation requires explicit confirmation'));
    return this.#serial(key, async controller => {
      const session = await this.#options.state.read(key), ticket = this.#tickets.get(key);
      if (!session || session.generation !== options.expectedGeneration) throw new SessionConflictError('Recovery belongs to a replaced session');
      if (!ticket || ticket.id !== options.recoveryId || ticket.fingerprint !== recoveryFingerprint(session)) throw new SessionConflictError('Recovery confirmation is stale or already consumed');
      const checkpoint = session.metadata.runtime_checkpoint;
      if (object(checkpoint) ? !runtimeCheckpointIsWellFormed(checkpoint) || checkpoint.phase === 'final_response' : !session.metadata.pending_user_turn) throw new Error('Recovery cannot continue this checkpoint');
      this.#tickets.delete(key); this.#activeResume.set(key, { controller, generation: session.generation });
      try {
        return await this.#turn(new InboundMessage({ channel: options.channel ?? 'cli', chatId: options.chatId ?? 'direct', senderId: 'system', content: CONTINUATION, sessionKeyOverride: key, sessionGeneration: session.generation }), { signal: controller.signal, resume: true, publishAcceptance: false, publishCompletion: false });
      } finally { this.#activeResume.delete(key); }
    }, options.signal);
  }
  processDirect(content: string, options: DirectTurnOptions & { sessionKey?: string; channel?: string; chatId?: string; senderId?: string; media?: string[]; metadata?: Metadata } = {}): Promise<OutboundMessage<AgentRuntime> | null> {
    if (options.channel === 'system') return Promise.reject(new Error("channel 'system' is reserved for internal messages"));
    return this.processMessage(new InboundMessage({ channel: options.channel ?? 'cli', chatId: options.chatId ?? 'direct', senderId: options.senderId ?? 'user', content, media: options.media, metadata: options.metadata, sessionKeyOverride: options.sessionKey ?? 'cli:direct' }), { ...options, publishCompletion: options.publishCompletion ?? false, publishAcceptance: options.publishAcceptance ?? false });
  }
  processMessage(input: InboundMessage, options: DirectTurnOptions = {}): Promise<OutboundMessage<AgentRuntime> | null> {
    const message = cloneRecoveryInbound(input), key = message.sessionKey;
    const captured: TurnOptions = { ...options, workspaceScope: options.subagentResultId ? null : currentWorkspaceScope() };
    if (options.automationHistory === undefined && message.isUserInput && message.content.trim() === '/stop') return this.stopSession(key, { expectedGeneration: message.sessionGeneration ?? undefined }).then(() => ({ channel: message.channel, chatId: message.chatId, content: '', metadata: { ...message.metadata }, event: { kind: 'command_result' as const, command: '/stop', parts: [{ key: 'stop.done', values: {} }], outcome: 'stopped' as const } }));
    const entry: InboxEntry = { options: captured, message, ready: Promise.resolve(), started: false, injected: false, durable: false, rejectedScope: false, duplicate: false, injectable: options.allowInjection === true && !options.ephemeral && message.isUserInput && !message.content.trimStart().startsWith('/') };
    const task = this.#serial(key, controller => { entry.started = true; return entry.duplicate || entry.rejectedScope || entry.injected && entry.durable ? Promise.resolve(null) : this.#turn(message, { ...captured, signal: controller.signal }); }, options.signal, async controller => {
      entry.signal = controller.signal;
      const inbox = this.#inboxes.get(key) ?? []; inbox.push(entry); this.#inboxes.set(key, inbox);
      entry.ready = (async () => {
        if (options.ephemeral || options.automationHistory !== undefined) return;
        const accepted = await this.#options.state.acceptFollowup(key, message);
        if (accepted.id && accepted.generation) {
          if (accepted.alreadyOwned || inbox.some(owner => owner.identity?.id === accepted.id && owner.identity.generation === accepted.generation)) {
            entry.duplicate = true; return;
          }
          entry.identity = { id: accepted.id, generation: accepted.generation };
        }
        if (accepted.id) message.metadata._recovery_followup_id = accepted.id;
        if (accepted.generation) this.#acceptedGenerations.set(controller, accepted.generation);
        const header = await this.#options.state.readHeader(key); controller.signal.throwIfAborted();
        if (accepted.generation !== null && header?.generation !== accepted.generation) { entry.rejectedScope = true; return; }
        if (message.sessionGeneration !== null && header?.generation !== message.sessionGeneration || message.requireExistingSession && !header) { entry.rejectedScope = true; return; }
        // Only accepted input in this exact durable generation can supersede
        // recovery. Pre-cancellation, rejected scope and failed journals leave
        // the recovery owner and its persisted interruption untouched.
        if (header) { message.sessionGeneration = header.generation; this.#acceptedGenerations.set(controller, header.generation); }
        const recovery = this.#activeResume.get(key);
        if (message.isUserInput && recovery && header?.generation === recovery.generation) recovery.controller.abort(new AgentLoopCancellation('Recovery superseded by new input', false));
      })();
      await entry.ready; if (!entry.duplicate) options.onInputAdmitted?.();
    });
    const result = task.finally(() => { const inbox = this.#inboxes.get(key); if (inbox) { const index = inbox.indexOf(entry); if (index >= 0) inbox.splice(index, 1); if (!inbox.length) this.#inboxes.delete(key); } });
    void result.catch(() => {}); return result;
  }
  offerSubagentResult(key: string, generation: string, taskId: string, content: string, signal: AbortSignal): Promise<boolean> {
    const inbox = this.#subagentResults.get(key);
    const row = subagentResultRow(taskId, content);
    if (!inbox || inbox.generation !== generation || signal.aborted || !subagentReportId(row)) return Promise.resolve(false);
    if (inbox.accepted.has(taskId)) return Promise.resolve(true);
    const pending = inbox.pending.get(taskId);
    if (pending) return pending.receipt;
    if (inbox.pending.size >= 128) return Promise.resolve(false);
    let resolve!: (accepted: boolean) => void;
    const receipt = new Promise<boolean>(complete => { resolve = complete; });
    const abort = () => {
      inbox.pending.delete(taskId);
      resolve(false);
    };
    signal.addEventListener('abort', abort, { once: true });
    inbox.pending.set(taskId, { row, receipt, settle: accepted => {
      signal.removeEventListener('abort', abort);
      resolve(accepted);
    } });
    return receipt;
  }
  async #scopeFor(message: InboundMessage, session: SessionRecord, options: TurnOptions): Promise<WorkspaceScope> {
    const base = message.channel === 'websocket' && Object.hasOwn(message.metadata, 'workspace_scope') ? await this.#workspaceScopes.forTurn(message.channel, message.metadata, session.metadata) : options.workspaceScope ?? await this.#workspaceScopes.forTurn(message.channel, message.metadata, session.metadata);
    const project = options.projectWorkspace ?? await this.#options.resolveProject?.(message, structuredClone(session));
    return project === undefined ? base : buildWorkspaceScope(project, base.accessMode, { sourceChannel: base.sourceChannel });
  }
  async #turn(message: InboundMessage, options: TurnOptions): Promise<OutboundMessage<AgentRuntime> | null> {
    const { state, bus, context, dataDirectory } = this.#options, key = message.sessionKey, turnId = randomUUID().replaceAll('-', ''), started = performance.now(), signal = options.signal ?? new AbortController().signal;
    let draft: SessionRecord, temporaryKey: string | null = null;
    if (options.ephemeral) {
      temporaryKey = `temporary:${randomUUID()}`;
      draft = await state.registerTransient(newSession(temporaryKey), options.policy ?? { persist: false, logContent: false, disabledTools: [] });
    } else {
      const existing = await state.read(key);
      if (!existing && (message.requireExistingSession || message.sessionGeneration !== null)) return null;
      draft = existing ?? await state.get(key);
      if (message.sessionGeneration !== null && message.sessionGeneration !== draft.generation) return null;
    }
    const subagentResult = message.isUserInput ? undefined : options.subagentResultId;
    const report = subagentResult ? subagentResultRow(subagentResult, message.content) : null;
    if ((options.automationHistory !== undefined || subagentResult) && (draft.metadata.pending_user_turn || draft.metadata.runtime_checkpoint)) throw new Error('Session has unfinished input');
    if (report && !subagentReportId(report)) throw new Error('Invalid subagent report');
    const savedReport = subagentResult ? draft.messages.find(row => subagentReportId(row) === subagentResult) : undefined;
    const summaryPhase = savedReport?._subagent_summary_phase;
    if (options.confirmedSubagentSummary && summaryPhase !== 'dispatching') return null;
    if (savedReport && summaryPhase !== 'prepared' && !options.confirmedSubagentSummary) return null;
    if (savedReport && savedReport.content !== message.content) throw new SessionConflictError('Pending subagent report changed');
    message.sessionGeneration = draft.generation;
    const ephemeral = !draft.policy.persist;
    let resultInbox: SubagentResultInbox | undefined;
    try {
      await referenceNonImageAttachments(message, path => this.#options.context.authorizeRead(path));
      signal.throwIfAborted();
      if (options.automationHistory !== undefined) await options.onAutomationReady?.(signal);
      signal.throwIfAborted();
      const recoveringReports = new Set<string>(), savedCheckpoint = draft.metadata.runtime_checkpoint;
      if (options.resume && object(savedCheckpoint)) {
        if (Array.isArray(savedCheckpoint.preceding_messages)) for (const row of savedCheckpoint.preceding_messages) {
          const id = object(row) ? subagentReportId(row) : null;
          if (id) recoveringReports.add(id);
        }
        if (Array.isArray(savedCheckpoint.recovered_subagent_result_ids)) for (const id of savedCheckpoint.recovered_subagent_result_ids) {
          if (typeof id === 'string' && draft.messages.some(row => subagentReportId(row) === id)) recoveringReports.add(id);
        }
      }
      if (restoreRuntimeCheckpoint(draft) || (!options.resume && restorePendingInterruption(draft))) {
        // Publish the restored rows and their continuation checkpoint together.
        // A second interruption can recover the same report from canonical history.
        if (recoveringReports.size) {
          draft.metadata.pending_user_turn = true;
          draft.metadata.runtime_checkpoint = { phase: 'model_input', iteration: 0, assistant_message: null,
            completed_tool_results: [], pending_tool_calls: [], preceding_messages: [],
            provider_state_checkpoint_version: 'v1', recovered_subagent_result_ids: [...recoveringReports] };
        }
        await state.restoreInterruption(draft);
      }
      const scope = await this.#scopeFor(message, draft, options);
      if (message.isUserInput) this.#workspaceScopes.persistMessageScope(draft, message);
      const runTurn = () => withWorkspaceScope(scope, async () => {
      const runtime = Object.freeze({ ...await this.#options.runtimeForSession(structuredClone(draft), message) }); signal.throwIfAborted();
      const baseTools = this.#options.toolsForTurn?.(draft, message, this.#options.tools, runtime, scope) ?? this.#options.tools, disabled = new Set(draft.policy.disabledTools);
      const tools: AgentTools = { definitions: structuredClone(baseTools.definitions.filter(item => !subagentResult && object(item.function) && !disabled.has(String(item.function.name)))), validate: baseTools.validate.bind(baseTools), execute: (name, args, toolSignal, activity) => baseTools.execute(name, args, toolSignal, ephemeral ? undefined : activity), concurrencySafe: baseTools.concurrencySafe?.bind(baseTools) };
      const project = scope.projectPath;
      const contextOptions: ContextOptions = { projectWorkspace: project, channel: message.channel, includeMemory: !ephemeral, hasCron: tools.definitions.some(item => object(item.function) && item.function.name === 'cron') };
      const history = await sessionModelHistory(draft, { dataDirectory, signal, recoverySubagentReports: recoveringReports }), previousCount = draft.messages.length;
      const blocks = await this.#options.runtimeContext?.(message, structuredClone(draft)) ?? [];
      const transcript = await context.buildTranscript({ history, currentMessage: message.content, currentRole: message.isUserInput ? 'user' : 'system', media: message.media, runtimeContextBlocks: blocks, inputMetadata: options.resume ? undefined : inputMetadata(message), sessionSummary: object(draft.metadata._last_summary) && typeof draft.metadata._last_summary.text === 'string' ? { text: draft.metadata._last_summary.text, last_active: typeof draft.metadata._last_summary.last_active === 'string' ? draft.metadata._last_summary.last_active : draft.updatedAt } : null }, contextOptions);
      signal.throwIfAborted();
      const current = transcript.at(-1)!, early = !options.resume && Boolean(message.content.trim() || message.media.length || blocks.length);
      if (report) Object.assign(current, report);
      if (typeof message.metadata._recovery_followup_id === 'string') current._recovery_followup_id = message.metadata._recovery_followup_id;
      if (options.resume) { current._hidden_history = { kind: 'internal_continuation' }; draft.metadata.pending_user_turn = true; }
      if (early && !savedReport) {
        const input = report ? { ...current, _subagent_summary_phase: 'prepared' }
          : options.automationHistory === undefined ? current : { ...current, content: options.automationHistory };
        await persistAgentMessages(draft, [input], { dataDirectory });
        if (options.automationHistory === undefined && !subagentResult) draft.metadata.pending_user_turn = true;
      }
      if (!options.resume) draft.metadata.request_origin = { message_id: typeof message.metadata.message_id === 'string' ? message.metadata.message_id : null, turn_id: turnId };
      if (subagentResult) draft.providerState = null;
      await state.prepareInput(draft); signal.throwIfAborted();
      if (options.publishAcceptance !== false) await this.#publisher.userInputAccepted(message, key);
      await this.#publisher.sessionTurnStarted(message, key); await this.#publisher.turnRuntimeAdmitted(message, key, runtime, turnId); await this.#publisher.runStatusChanged(message, key, 'running', Date.now() / 1000);
      const events = new EventSink(async (event, eventSignal) => { eventSignal?.throwIfAborted(); if (options.routeChannelEvents !== false && routable(event, message, options.enableStreaming === true)) await bus.publishEvent(event, message.channel, message.chatId, message.metadata); });
      const injectedEntries = new Map<string, InboxEntry>();
      const inject = async (): Promise<ConfigObject[]> => {
        if (options.ephemeral || subagentResult || options.automationHistory !== undefined || message.content.trimStart().startsWith('/')) return [];
        const snapshot = (this.#inboxes.get(key) ?? []).filter(entry => !entry.started && !entry.injected);
        const rows: { entry: InboxEntry; id: string; row: ConfigObject }[] = [];
        for (const entry of snapshot) {
          try { await entry.ready; } catch { continue; } // Its own turn reports failed admission.
          signal.throwIfAborted();
          if (entry.duplicate || entry.rejectedScope || entry.signal?.aborted) continue;
          if (!entry.injectable) break;
          const input = cloneRecoveryInbound(entry.message);
          await referenceNonImageAttachments(input, path => this.#options.context.authorizeRead(path));
          if (input.sessionGeneration !== null && input.sessionGeneration !== draft.generation) break;
          const inputScope = await this.#scopeFor(input, draft, entry.options);
          if (inputScope.projectPath !== scope.projectPath || inputScope.accessMode !== scope.accessMode || inputScope.sourceChannel !== scope.sourceChannel || JSON.stringify(inputScope.sandboxStatus) !== JSON.stringify(scope.sandboxStatus)) break;
          const extra = await this.#options.runtimeContext?.(input, structuredClone(draft)) ?? [];
          const converted = await context.buildTranscript({ history: [], currentMessage: input.content, currentRole: 'user', media: input.media, runtimeContextBlocks: extra, inputMetadata: inputMetadata(input) }, contextOptions);
          const row = converted.at(-1)!;
          const id = typeof input.metadata._recovery_followup_id === 'string' ? input.metadata._recovery_followup_id : randomUUID();
          row._recovery_followup_id = id; rows.push({ entry, id, row });
        }
        signal.throwIfAborted();
        // Conversion owns a finite snapshot. Nothing is removed/marked until
        // the entire conversion succeeds, so failures preserve FIFO ownership.
        const live = rows.filter(({ entry }) => !entry.signal?.aborted);
        for (const { entry, id } of live) { entry.injected = true; injectedEntries.set(id, entry); }
        return live.map(item => item.row);
      };
      const acceptsResults = !ephemeral && !subagentResult && !options.resume && options.automationHistory === undefined &&
        message.isUserInput && !message.content.trimStart().startsWith('/');
      if (acceptsResults) {
        resultInbox = { generation: draft.generation, pending: new Map(), accepted: new Set() };
        this.#subagentResults.set(key, resultInbox);
      }
      const pendingResults = (): ConfigObject[] => [...resultInbox?.pending.values() ?? []].map(item => item.row);
      const runnerEvents = events;
      const checkpoint = async (payload: AgentCheckpoint) => {
        const preceding = newSession('checkpoint'); preceding.policy = draft.policy; preceding.generation = draft.generation;
        await persistAgentMessages(preceding, payload.preceding_messages.filter(row => !(object(row._hidden_history) && row._hidden_history.kind === 'internal_continuation')), { dataDirectory, storeImages: !ephemeral });
        const record: ConfigObject = { phase: payload.phase, iteration: payload.iteration, model: payload.model, assistant_message: payload.assistant_message, completed_tool_results: payload.completed_tool_results, pending_tool_calls: payload.pending_tool_calls, preceding_messages: preceding.messages, consumed_followup_ids: [...preceding.consumedFollowupIds] };
        if (recoveringReports.size) record.recovered_subagent_result_ids = [...recoveringReports];
        if (Object.hasOwn(payload, 'provider_state')) { record.provider_state_checkpoint_version = 'v1'; draft.providerState = null; }
        await state.checkpointView(draft, record);
        for (const id of preceding.consumedFollowupIds) { const entry = injectedEntries.get(id); if (entry) entry.durable = true; }
      };
      const retry = { ...this.#options.retry, events: runnerEvents }, model = runtime.model instanceof FallbackAgentModel ? runtime.model.withRetry({ ...retry, onFallbackSelected: async (model, signal) => { await runnerEvents.emit({ kind: 'turn_model_updated', model, modelPreset: runtime.modelPreset, fallback: true }, signal); } }) : new RetryingAgentModel(runtime.model, retry);
      // The saved report alone proves admission to storage. Once dispatch is
      // possible, another model attempt requires confirmation until settlement.
      if (subagentResult) {
        const stored = draft.messages.find(row => subagentReportId(row) === subagentResult);
        if (!stored) throw new SessionConflictError('Subagent report was not prepared');
        if (stored._subagent_summary_phase === 'prepared') {
          stored._subagent_summary_phase = 'dispatching';
          await state.prepareInput(draft);
        }
      }
      const result = await new AgentRunner().run({ initialMessages: transcript, model, modelName: runtime.modelName, tools, maxIterations: this.#options.maxIterations ?? 40, maxToolResultChars: this.#options.maxToolResultChars ?? 65536, maxTokens: runtime.maxTokens, temperature: runtime.temperature, reasoningEffort: runtime.reasoningEffort, contextWindowTokens: runtime.contextWindowTokens, sessionKey: key, providerStateEnabled: runtime.providerStateEnabled, providerState: draft.providerState, events: runnerEvents, onCheckpoint: options.automationHistory === undefined && !subagentResult ? checkpoint : undefined, injectionCallback: async () => [...await inject(), ...pendingResults()], acceptSubagentResults: acceptsResults,
        canInject: row => typeof row._recovery_followup_id !== 'string' || !injectedEntries.get(row._recovery_followup_id)?.signal?.aborted,
        onInjected: async (accepted, acceptedTranscript, iteration) => {
          const ids = accepted.map(subagentReportId).filter((id): id is string => id !== null);
          if (!ids.length) return;
          await checkpoint({ phase: 'model_input', iteration, model: runtime.modelName, assistant_message: null,
            completed_tool_results: [], pending_tool_calls: [], preceding_messages: acceptedTranscript.slice(transcript.length), provider_state: null });
          for (const id of ids) {
            resultInbox?.accepted.add(id);
            resultInbox?.pending.get(id)?.settle(true);
            resultInbox?.pending.delete(id);
          }
        }, acceptedHistoryBoundary: 1 + history.length, activeSummary: object(draft.metadata._last_summary) && typeof draft.metadata._last_summary.text === 'string' ? draft.metadata._last_summary.text : null, consolidateHistory: this.#options.consolidateHistory, buildSummaryTranscript: async summary => [{ role: 'system', content: await context.buildSystemPrompt(contextOptions, { text: summary, last_active: localTimestamp() }) }] }, signal);
      const latency = Math.max(0, Math.trunc(performance.now() - started)), skip = options.resume || savedReport ? transcript.length : transcript.length - (early ? 0 : 1);
      const boundaries = await persistAgentMessages(draft, result.messages.slice(skip), { dataDirectory, latencyMs: latency, storeImages: !ephemeral });
      const summaryCompleted = subagentResult && result.stop_reason === 'completed' && result.final_content?.trim();
      if (summaryCompleted) {
        const stored = draft.messages.find(row => subagentReportId(row) === subagentResult);
        if (stored) delete stored._subagent_summary_phase;
      }
      if (!ephemeral && result.usage) draft.metadata._last_usage = usageRecord(result.usage);
      if (!ephemeral) { if (result.stop_reason === 'max_iterations') draft.metadata._stopped_at_iteration_limit = true; else delete draft.metadata._stopped_at_iteration_limit; }
      if (!ephemeral) draft.providerState = result.providerState ?? null;
      await state.finishTurn(draft);
      for (const entry of injectedEntries.values()) entry.durable = true;
      if (!ephemeral && result.summary_checkpoint) {
        const boundary = result.summary_checkpoint.transcript_boundary, archiveEnd = boundary === skip - 1 ? previousCount : boundary >= skip && boundary - skip < boundaries.length ? boundaries[boundary - skip] : null;
        if (archiveEnd !== null) await state.commitSummary(draft, result.summary_checkpoint.summary, archiveEnd);
      }
      this.#publisher.recordTurnLatency(key, latency, turnId); this.#publisher.recordTurnUsage(key, result.round_usages, turnId);
      if (!ephemeral) await this.#publisher.sessionTurnPersisted(message, key, turnId);
      const automation = options.automationHistory !== undefined;
      const failed = result.stop_reason === 'error' || Boolean(subagentResult && !summaryCompleted) || automation && (result.stop_reason === 'empty_final_response' ||
        result.stop_reason === 'max_iterations' && !result.finalizedAtIterationLimit);
      if (options.publishCompletion !== false) await this.#publisher.turnCompleted({ channel: message.channel, chatId: message.chatId, sessionKey: key, metadata: message.metadata, runId: turnId, outcome: failed ? 'failed' : 'completed', failureKind: failed ? 'model' : null });
      return { channel: message.channel, chatId: message.chatId, content: result.final_content ?? '',
        metadata: { ...message.metadata, latency_ms: latency, ...(automation && failed ? { _automation_stop_reason: result.stop_reason } : {}) } };
      });
      if (!ephemeral) return await runTurn();
      const hasCron = this.#options.tools.definitions.some(item => object(item.function) && item.function.name === 'cron' && !draft.policy.disabledTools.includes('cron'));
      return await withFileExclusions(await context.memoryResourcePaths(), () => hasCron ? runTurn() : withFileExclusions([join(context.workspace, 'HEARTBEAT.md')], runTurn, { writesOnly: true }));
    } catch (error) {
      if (options.automationHistory === undefined && signal.aborted && signal.reason instanceof AgentLoopCancellation && !signal.reason.preserveCheckpoint) {
        const current = await state.read(draft.key);
        if (current && current.generation === draft.generation) { restoreRuntimeCheckpoint(current); await state.finishTurn(current); }
      }
      if (options.publishCompletion !== false) await this.#publisher.turnCompleted({ channel: message.channel, chatId: message.chatId, sessionKey: key, metadata: message.metadata, runId: turnId, outcome: signal.aborted ? 'cancelled' : 'failed', failureKind: signal.aborted ? null : 'internal' });
      throw error;
    } finally {
      if (resultInbox) {
        if (this.#subagentResults.get(key) === resultInbox) this.#subagentResults.delete(key);
        for (const entry of resultInbox.pending.values()) entry.settle(false);
      }
      this.#publisher.clearTurn(key, turnId); await this.#publisher.runStatusChanged(message, key, 'idle'); if (temporaryKey) await state.discard(temporaryKey); }
  }
}
