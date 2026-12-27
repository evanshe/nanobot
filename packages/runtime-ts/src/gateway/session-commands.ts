import { randomUUID } from 'node:crypto';
import type { ContextBuilder } from '../agent/context.ts';
import { sessionModelHistory } from '../agent/history.ts';
import type { AgentRuntime } from '../agent/loop.ts';
import type { MemoryArchiveInput, OrdinaryMemoryArchiver } from '../agent/memory-archive.ts';
import type { MemoryJournal } from '../agent/memory-journal.ts';
import type { MessageBus } from '../bus/index.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { isPathWithin } from '../security/paths.ts';
import { validateWorkspaceScopePayload, withWorkspaceScope, WorkspaceScopeError } from '../security/workspace.ts';
import type { WorkspaceDefaults } from '../security/workspace.ts';
import { HistoryFact } from '../session/history.ts';
import type { SessionRecord } from '../session/records.ts';
import type { SessionState } from '../session/state.ts';
import { SUMMARY_CONTINUATION } from '../agent/requests.ts';
import type { GatewayConfiguration } from './configuration.ts';
import type { DevelopmentModelRuntime } from './development-model-runtime.ts';
import { commandLocaleCode } from './command-locale.ts';
import copy from './session-command-copy.json' with { type: 'json' };
import { GatewayReadError } from './reads.ts';

type SessionCommandOwners = { state: SessionState; configuration: GatewayConfiguration; runtime: Pick<DevelopmentModelRuntime, 'resolve'>; context: ContextBuilder; defaults: WorkspaceDefaults; journal: MemoryJournal; archiver: OrdinaryMemoryArchiver; bus: MessageBus<AgentRuntime> };
/** Ordinary session commands only; their archive snapshots never enter the temporary owner. */
export class GatewaySessionCommands {
  readonly #owners: SessionCommandOwners; readonly #archives = new Set<Promise<void>>(); readonly #detachPending: () => void; #closed = false;
  constructor(owners: SessionCommandOwners) { this.#owners = owners; this.#detachPending = owners.bus.admission.registerPendingWork(() => this.#archives.size > 0); }
  async #archiveInput(session: SessionRecord, signal: AbortSignal): Promise<MemoryArchiveInput | null> {
    const sourceMessages = structuredClone(session.messages.slice(session.lastArchived).filter(message => !message._command && !(message._hidden_history && message.content === SUMMARY_CONTINUATION)));
    if (!sourceMessages.length) return null;
    const { configuration, runtime, context, defaults, journal } = this.#owners;
    await journal.prepareWrite(signal); signal.throwIfAborted();
    const generation = await configuration.run(current => runtime.resolve(current, { usageSource: 'system', metadata: session.metadata, hasMedia: false, environment: configuration.environment })); signal.throwIfAborted();
    try {
      const scope = await validateWorkspaceScopePayload(session.metadata.workspace_scope, defaults);
      if (!defaults.authorizeProject && (!scope.restrictToWorkspace || !await isPathWithin(scope.projectPath, defaults.defaultWorkspace, defaults))) throw new GatewayReadError(501, 'only restricted projects within the configured development workspace are implemented');
      return await withWorkspaceScope(scope, async () => {
        const history = await sessionModelHistory(session, { dataDirectory: '', view: 'text', preserveNullContent: true, signal }), summary = object(session.metadata._last_summary) && typeof session.metadata._last_summary.text === 'string' ? { text: session.metadata._last_summary.text, last_active: typeof session.metadata._last_summary.last_active === 'string' ? session.metadata._last_summary.last_active : session.updatedAt } : null;
        const transcript = await context.buildTranscript({ history, currentMessage: null, sessionSummary: summary }, { projectWorkspace: scope.projectPath, channel: 'websocket', includeMemory: true, hasCron: false }); signal.throwIfAborted();
        return { sourceMessages, history: transcript, runtime: generation, sessionKey: session.key, previousSummary: summary?.text, inputTokenBudget: generation.contextWindowTokens - generation.maxTokens - 1024 };
      });
    } catch (error) { if (error instanceof WorkspaceScopeError) throw new GatewayReadError(error.status, error.message); throw error; }
  }
  async compact(session: SessionRecord, turn: string, locale: string | undefined, signal: AbortSignal, route?: { channel: string; chatId: string; metadata: ConfigObject }): Promise<string | null> {
    if (this.#closed) throw new GatewayReadError(503, 'session commands are closing');
    session = structuredClone(session); signal.throwIfAborted();
    const hasMessages = session.messages.slice(session.lastArchived).some(message => !message._command && !(message._hidden_history && message.content === SUMMARY_CONTINUATION));
    if (!hasMessages) { const language = commandLocaleCode(locale || this.#owners.configuration.environment.LC_ALL || this.#owners.configuration.environment.LC_MESSAGES || this.#owners.configuration.environment.LANG || 'en'), translations: Readonly<Record<string, string>> = copy['compact.empty']; return translations[language] ?? translations.en; }
    const compactionId = randomUUID().replaceAll('-', ''), transition = (phase: 'started' | 'succeeded' | 'failed' | 'cancelled') => this.#owners.bus.publishEvent({ kind: 'context_compaction', compactionId, phase, notify: true, reason: 'manual' }, route?.channel ?? 'websocket', route?.chatId ?? session.key.slice('websocket:'.length), route?.metadata ?? { webui_turn_id: turn });
    await transition('started');
    try {
      const input = await this.#archiveInput(session, signal); signal.throwIfAborted();
      const summary = input ? await this.#owners.archiver.archive(input, signal) : null;
      if (!summary) throw new Error('Could not compact the session');
      await this.#owners.state.commitSummary(session, summary, session.messages.length, signal); await transition('succeeded'); return null;
    } catch (error) { await transition(signal.aborted ? 'cancelled' : 'failed'); throw error; }
  }
  async reset(session: SessionRecord, turn: string, locale: string | undefined, signal: AbortSignal): Promise<{ reply: ConfigObject; end: ConfigObject }> {
    if (this.#closed) throw new GatewayReadError(503, 'session commands are closing');
    if (!session.policy.persist || session.metadata.session_type !== undefined && session.metadata.session_type !== 'conversation') throw new GatewayReadError(404, 'session not found');
    session = structuredClone(session); const input = await this.#archiveInput(session, signal); signal.throwIfAborted();
    const language = commandLocaleCode(locale || this.#owners.configuration.environment.LC_ALL || this.#owners.configuration.environment.LC_MESSAGES || this.#owners.configuration.environment.LANG || 'en'), translations: Readonly<Record<string, string>> = copy['new.done'], text = translations[language] ?? translations.en;
    // After admission the reset, new-generation display and scheduling drain together.
    // Background archival remains best effort, as in Python; it is not a durable archive job queue.
    await this.#owners.state.getWithInitialMetadata(session.key, session.metadata);
    await this.#owners.state.reset(session.key);
    const current = await this.#owners.state.read(session.key); if (!current) throw new Error('reset session disappeared');
    const answer = { text, side_channel: true, response_input_ids: [`user:${turn}`] }, completion = { outcome: 'completed' }, created = Date.now();
    await this.#owners.state.appendHistoryAndMutateMetadata(session.key, [new HistoryFact('answer', answer, { turnId: turn, phase: 'answer', sequence: 2, createdAtMs: created }), new HistoryFact('completion', completion, { turnId: turn, phase: 'complete', sequence: 3, createdAtMs: created })], metadata => { delete metadata._webui_preset_draft; }, current.generation);
    if (input) {
      const task = this.#owners.archiver.archive(input).then(() => {}, () => { if (!this.#closed) console.warn('Could not archive the previous session'); }); this.#archives.add(task); void task.finally(() => this.#archives.delete(task));
    }
    return { reply: { event: 'message', ...answer, turn_id: turn, turn_phase: 'answer', turn_seq: 2 }, end: { event: 'turn_end', ...completion, turn_id: turn, turn_phase: 'complete', turn_seq: 3 } };
  }
  async close(): Promise<void> { this.#closed = true; await this.#owners.archiver.close(); await Promise.allSettled([...this.#archives]); await this.#owners.journal.close(); this.#detachPending(); }
}
