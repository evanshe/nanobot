import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentRunner } from '../agent/runner.ts';
import type { AgentRunResult, AgentTools } from '../agent/runner.ts';
import { persistAgentMessages } from '../agent/persistence.ts';
import { ContextWindowExceededError } from '../agent/requests.ts';
import type { OrdinaryMemoryArchiver } from '../agent/memory-archive.ts';
import type { ContextBuilder } from '../agent/context.ts';
import type { AgentRuntime } from '../agent/loop.ts';
import { RetryingAgentModel } from '../agent/retry.ts';
import { EventSink } from '../bus/index.ts';
import type { RuntimeAdmission } from '../bus/admission.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { currentFileExclusions, withCapturedFileExclusions, withFileExclusions } from '../execution/files.ts';
import type { FileExclusions } from '../execution/files.ts';
import { withWorkspaceScope } from '../security/workspace.ts';
import type { WorkspaceScope } from '../security/workspace.ts';
import type { SessionState } from '../session/state.ts';
import type { SessionRecord } from '../session/records.ts';
import { automationSessionGeneration } from './automation-models.ts';
import { gatewayUsage } from './usage.ts';
import { GatewayReadError } from './reads.ts';
import { activeSubagentStates, isSubagentId, subagentKey, taskRow, taskSnapshot } from './subagent-status.ts';
import type { SubagentOwner, SubagentStatus } from './subagent-status.ts';

const maxActive = 128, maxRetained = 128, maxMessages = 128, maxInbox = 16;
const pendingNotice = '_subagent_notice_pending';
const seconds = () => Date.now() / 1000;
const reply = (value: string, maximum: number) => [...value].slice(0, maximum).join('');
const unavailable = () => new GatewayReadError(404, 'task unavailable');
type Message = { id: string; text: string };
type Task = {
  owner: SubagentOwner; status: SubagentStatus; child: SessionRecord | null; controller: AbortController;
  tools: AgentTools; runtime: AgentRuntime; scope: WorkspaceScope; inbox: Message[];
  done: Promise<void>; settled: () => void; release: () => void; inline: boolean; suppressNotice: boolean;
  partial: string; lastProgressAt: number; persistence: Promise<void>;
  execution?: Promise<void>; fileExclusions: FileExclusions;
};
type Notice = { key: string; controller: AbortController; task: Promise<void> };
export type SubagentOptions = {
  sessions: SessionState; context: ContextBuilder; dataDirectory: string; admission: RuntimeAdmission;
  concurrency: number; maxIterations: number; maxResultChars: number;
  archive?: Pick<OrdinaryMemoryArchiver, 'archive'>;
  changed?: (owner: SubagentOwner, status: SubagentStatus) => Promise<void>;
  announce?: (owner: SubagentOwner, status: SubagentStatus, signal: AbortSignal, confirmedSummary?: boolean) => Promise<boolean>;
};
type CreateSpec = {
  owner: SubagentOwner; text: string; label?: string; inline: boolean; temperature?: number;
  tools: AgentTools; scope: WorkspaceScope; runtime: AgentRuntime;
};

export class GatewaySubagents {
  readonly #options: SubagentOptions;
  readonly #tasks = new Map<string, Task>();
  readonly #queue: Task[] = [];
  readonly #detach: () => void;
  readonly #admissions = new Set<Promise<SubagentStatus>>();
  readonly #notices = new Map<string, Notice & { childGeneration: string }>();
  readonly #summaryRetries = new Map<string, Notice>();
  #running = 0;
  #closed = false;
  constructor(options: SubagentOptions) {
    this.#options = options;
    this.#detach = options.admission.registerPendingWork(() => this.#admissions.size > 0 || this.#tasks.size > 0 ||
      this.#notices.size > 0 || this.#summaryRetries.size > 0 || this.#running > 0);
  }

  async recover(): Promise<void> {
    const rows = await this.#options.sessions.snapshot(snapshot => snapshot.all(
      `SELECT child.key,child.metadata FROM sessions child
      WHERE json_extract(child.metadata,'$.session_type')='subagent'
      AND json_extract(child.metadata,'$.subagent_task.state') IN ('queued','running','stopping')
      AND EXISTS (SELECT 1 FROM sessions parent
        WHERE parent.key=json_extract(child.metadata,'$.parent_session_key')
        AND parent.generation=json_extract(child.metadata,'$.parent_generation'))`,
    ));
    for (const row of rows) {
      let value: ReturnType<typeof taskRow>;
      try { value = taskRow(row); }
      catch { continue; }
      if (!value || typeof row.key !== 'string') continue;
      const status = value.status;
      status.state = status.phase = 'interrupted';
      status.stop_reason = 'host_restarted';
      status.completed_at = seconds();
      status.partial = Boolean(status.result);
      status.revision++;
      for (const id of Object.keys(status.receipts)) if (status.receipts[id] === 'accepted') status.receipts[id] = 'undelivered';
      await this.#options.sessions.updateMetadata(row.key, { subagent_task: status });
    }
  }

  async restoreNotices(): Promise<void> {
    if (!this.#options.announce) return;
    const rows = await this.#options.sessions.snapshot(snapshot => snapshot.all(
      `SELECT child.key,child.generation,child.metadata FROM sessions child
      WHERE json_extract(child.metadata,'$.session_type')='subagent'
      AND json_type(child.metadata,'$._subagent_notice_pending')='true'
      AND EXISTS (SELECT 1 FROM sessions parent
        WHERE parent.key=json_extract(child.metadata,'$.parent_session_key')
        AND parent.generation=json_extract(child.metadata,'$.parent_generation'))`,
    ));
    for (const row of rows) {
      let value: ReturnType<typeof taskRow>;
      try { value = taskRow(row); } catch { continue; }
      if (!value || activeSubagentStates.has(value.status.state) || typeof row.generation !== 'string') continue;
      const key = value.metadata.parent_session_key, generation = value.metadata.parent_generation;
      if (typeof key !== 'string' || typeof generation !== 'string') continue;
      this.#startNotice({ key, generation, durable: true, logContent: false, turnId: value.status.origin_turn_id }, value.status, row.generation);
    }
  }

  create(spec: CreateSpec, signal: AbortSignal): Promise<SubagentStatus> {
    const work = this.#create(spec, currentFileExclusions(), signal);
    this.#admissions.add(work);
    void work.finally(() => this.#admissions.delete(work)).catch(() => {});
    return work;
  }

  async #create(spec: CreateSpec, fileExclusions: FileExclusions, signal: AbortSignal): Promise<SubagentStatus> {
    this.#options.admission.check();
    signal.throwIfAborted();
    if (this.#closed || this.#tasks.size + this.#admissions.size + this.#notices.size >= maxActive) throw new GatewayReadError(503, 'subagent capacity exceeded');
    if (!spec.text.trim() || Buffer.byteLength(spec.text) > 64_000) throw new GatewayReadError(400, 'subagent task must contain at most 64,000 bytes');
    const release = this.#options.admission.activity();
    const status: SubagentStatus = {
      task_id: randomUUID(), revision: 1, origin_message_id: null, origin_turn_id: spec.owner.turnId,
      created_at: seconds(), completed_at: null, label: reply(spec.label?.trim() || spec.text, 120),
      task_description: spec.text, state: 'queued', phase: 'queued', elapsed_seconds: 0, iteration: 0,
      tool_events: [], usage: null, receipts: {}, result: null, partial: false, stop_reason: null, error: null,
    };
    let child: SessionRecord | null = null, task: Task | undefined;
    try {
      if (spec.owner.durable) child = await this.#options.sessions.createSubagent(spec.owner.key, spec.owner.generation,
        subagentKey(status.task_id), { subagent_task: status, workspace_scope: spec.scope.metadata() }, spec.text, signal);
      signal.throwIfAborted();
      if (this.#closed) throw new GatewayReadError(503, 'subagent service is closing');
      let settled!: () => void;
      const done = new Promise<void>(resolve => { settled = resolve; });
      task = { owner: spec.owner, scope: spec.scope, status, child, tools: spec.tools, inline: spec.inline || !spec.owner.durable,
        runtime: spec.temperature === undefined ? spec.runtime : { ...spec.runtime, temperature: spec.temperature },
        controller: new AbortController(), inbox: [], release, done, settled, partial: '', suppressNotice: false,
        lastProgressAt: 0, fileExclusions, persistence: Promise.resolve() };
      this.#tasks.set(status.task_id, task);
      this.#queue.push(task);
      await this.#notify(task);
      this.#pump();
      if (task.inline) {
        const owned = task;
        const cancel = () => { owned.suppressNotice = true; this.#requestStop(owned); };
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
        try { await owned.done; signal.throwIfAborted(); }
        finally { signal.removeEventListener('abort', cancel); }
      }
      return structuredClone(status);
    } catch (error) {
      if (!task) {
        release();
        if (child) await this.#options.sessions.delete(child.key, { expectedGeneration: child.generation });
      }
      throw error;
    }
  }

  async #notify(task: Task): Promise<void> {
    if (task.owner.durable) await this.#options.changed?.(task.owner, structuredClone(task.status)).catch(() => {});
  }

  #pump(): void {
    while (!this.#closed && this.#running < this.#options.concurrency && this.#queue.length) {
      const task = this.#queue.shift()!;
      if (task.status.state !== 'queued') continue;
      this.#running++;
      task.status.state = task.status.phase = 'running';
      task.execution = withCapturedFileExclusions(task.fileExclusions, () => this.#run(task))
        .finally(() => { this.#running--; this.#pump(); });
      void task.execution.catch(() => {});
    }
  }

  async #observe(task: Task, transcript?: readonly ConfigObject[], delivered: readonly string[] = [], announce = false): Promise<void> {
    if (task.status.state === 'running' && task.partial) {
      task.status.result = task.partial;
      task.status.partial = true;
    }
    task.status.revision++;
    task.status.elapsed_seconds = Math.round(Math.max(0, (task.status.completed_at ?? seconds()) - task.status.created_at) * 10) / 10;
    const snapshot = structuredClone(task.status);
    const save = task.persistence.catch(() => {}).then(async () => {
      snapshot.receipts = { ...task.status.receipts };
      for (const id of delivered) if (snapshot.receipts[id] === 'accepted') snapshot.receipts[id] = 'delivered';
      if (task.child) {
        const draft = await this.#options.sessions.read(task.child.key);
        if (!draft || draft.generation !== task.child.generation) throw unavailable();
        draft.metadata.subagent_task = snapshot;
        if (announce) draft.metadata[pendingNotice] = true;
        if (transcript) {
          draft.messages = [];
          const messages = transcript.filter(message => message.role !== 'system').map(({ _subagent_receipt: _receipt, ...message }) => message);
          await persistAgentMessages(draft, messages, { dataDirectory: this.#options.dataDirectory });
        }
        await this.#options.sessions.prepareInput(draft);
      }
      for (const id of delivered) if (task.status.receipts[id] === 'accepted') task.status.receipts[id] = 'delivered';
      if (task.owner.durable) await this.#options.changed?.(task.owner, snapshot).catch(() => {});
    });
    task.persistence = save;
    await save;
  }

  async #run(task: Task): Promise<void> {
    let result: AgentRunResult | undefined, error: unknown;
    const signal = task.controller.signal;
    try {
      await this.#observe(task);
      signal.throwIfAborted();
      const prompt = await this.#options.context.subagentPrompt(task.scope.projectPath ?? this.#options.context.workspace, task.owner.durable);
      const events = new EventSink(async event => {
        if (signal.aborted) return;
        if (event.kind === 'stream_delta') {
          task.partial = reply(task.partial + event.content, this.#options.maxResultChars);
          if (task.owner.durable && Date.now() - task.lastProgressAt >= 250) {
            task.lastProgressAt = Date.now();
            await this.#observe(task);
          }
        }
        if (event.kind === 'progress' && event.toolEvents?.length) {
          const changes = event.toolEvents.flatMap(item => typeof item.name === 'string' && typeof item.phase === 'string'
            ? [{ name: item.name, status: item.phase }] : []);
          if (changes.length) {
            task.status.tool_events = [...task.status.tool_events, ...changes].slice(-40);
            return this.#observe(task);
          }
        }
      });
      const runtime = task.runtime;
      const initialMessages: ConfigObject[] = [{ role: 'system', content: prompt }, { role: 'user', content: task.status.task_description }];
      const archive = this.#options.archive;
      const execute = () => withWorkspaceScope(task.scope, () => new AgentRunner().run({
        initialMessages,
        model: new RetryingAgentModel(runtime.model, { events }), modelName: runtime.modelName, tools: task.tools,
        maxIterations: this.#options.maxIterations, maxToolResultChars: this.#options.maxResultChars, maxTokens: runtime.maxTokens,
        temperature: runtime.temperature, reasoningEffort: runtime.reasoningEffort, contextWindowTokens: runtime.contextWindowTokens,
        sessionKey: subagentKey(task.status.task_id), events, finalizeOnMaxIterations: false,
        providerStateEnabled: task.owner.durable && runtime.providerStateEnabled,
        consolidateHistory: archive ? async (accepted, previousSummary, archiveSignal) => {
          const source = accepted.filter(message => message.role !== 'system' && message.role !== 'developer');
          const maxTokens = Math.min(512, runtime.maxTokens);
          return archive.archive({
            sourceMessages: source, history: accepted, runtime: { ...runtime, maxTokens },
            sessionKey: subagentKey(task.status.task_id), previousSummary, tools: [], persist: false,
            inputTokenBudget: Math.max(0, runtime.contextWindowTokens - maxTokens - 1024),
            fallbackMaxTokens: maxTokens,
          }, archiveSignal);
        } : undefined,
        maxIterationsMessage: 'Task stopped at its iteration limit before producing a final response.',
        onCheckpoint: async checkpoint => {
          signal.throwIfAborted();
          task.status.phase = checkpoint.phase;
          task.status.iteration = checkpoint.iteration;
          const transcript = [...initialMessages, ...checkpoint.preceding_messages, ...checkpoint.assistant_message ? [checkpoint.assistant_message] : [], ...checkpoint.completed_tool_results];
          await this.#observe(task, transcript);
        },
        injectionCallback: async injectionSignal => {
          injectionSignal.throwIfAborted();
          const batch = task.inbox.splice(0);
          if (!batch.length) return [];
          return batch.map(item => ({ role: 'user', content: item.text, _subagent_receipt: item.id }));
        },
        onInjected: async (accepted, transcript) => {
          const receipts = accepted.flatMap(message => typeof message._subagent_receipt === 'string' ? [message._subagent_receipt] : []);
          await this.#observe(task, transcript, receipts);
        },
      }, signal));
      const run = () => withFileExclusions([join(this.#options.context.workspace, 'HEARTBEAT.md')], execute, { writesOnly: true });
      result = task.owner.durable ? await run() : await withFileExclusions(await this.#options.context.memoryResourcePaths(), run);
    } catch (failure) { error = failure; }
    await this.#finish(task, result, error);
  }

  async #finish(task: Task, result?: AgentRunResult, failure?: unknown): Promise<void> {
    const status = task.status;
    if (!activeSubagentStates.has(status.state)) return;
    const cancelled = task.controller.signal.aborted;
    status.state = cancelled ? 'cancelled' : result?.stop_reason === 'completed' ? 'done'
      : result?.stop_reason === 'max_iterations' ? 'incomplete' : 'error';
    status.phase = status.state;
    const contextExceeded = failure instanceof ContextWindowExceededError;
    status.stop_reason = cancelled ? 'cancelled' : contextExceeded ? 'context_window_exceeded' : result?.stop_reason ?? 'error';
    status.error = status.state === 'error' ? contextExceeded ? 'The child task could not fit in its model context after consolidation.'
      : result?.stop_reason === 'empty_final_response' ? 'The child model returned no final response.' : 'Subagent execution failed.' : null;
    status.result = cancelled || status.state === 'incomplete' ? task.partial || null : result?.stop_reason === 'completed'
      ? reply(result.final_content ?? '', this.#options.maxResultChars) : null;
    status.partial = status.state !== 'done' && Boolean(status.result);
    status.completed_at = seconds();
    if (result) status.tool_events = result.tool_events.flatMap(event => typeof event.name === 'string' && typeof event.status === 'string' ? [{ name: event.name, status: event.status }] : []).slice(-40);
    if (result?.usage) status.usage = gatewayUsage(result.usage);
    for (const id of Object.keys(status.receipts)) if (status.receipts[id] === 'accepted') status.receipts[id] = 'undelivered';
    try {
      const announce = Boolean(task.child && !this.#closed && !task.suppressNotice && !task.inline && this.#options.announce);
      // The terminal child row, transcript and pending parent delivery are one write.
      await this.#observe(task, result?.messages, [], announce);
      if (announce && !task.suppressNotice && task.child) this.#startNotice(task.owner, structuredClone(status), task.child.generation);
    } catch { /* A deleted child cannot publish or announce a result. */ }
    finally { this.#tasks.delete(status.task_id); task.release(); task.settled(); }
  }

  #startNotice(owner: SubagentOwner, status: SubagentStatus, childGeneration: string): void {
    if (this.#closed || this.#notices.has(status.task_id)) return;
    const controller = new AbortController();
    const task = this.#deliverNotice(owner, status, childGeneration, controller.signal)
      .finally(() => this.#notices.delete(status.task_id));
    this.#notices.set(status.task_id, { key: owner.key, childGeneration, controller, task });
    void task.catch(() => {});
  }

  async #deliverNotice(owner: SubagentOwner, status: SubagentStatus, generation: string, signal: AbortSignal): Promise<void> {
    const key = subagentKey(status.task_id);
    while (!signal.aborted) {
      try {
        await this.#options.admission.waitUntilOpen(signal);
        const child = await this.#options.sessions.readHeader(key, signal);
        if (child?.generation !== generation || child.metadata[pendingNotice] !== true ||
            child.metadata.parent_session_key !== owner.key || child.metadata.parent_generation !== owner.generation) return;
        if (await this.#options.announce!(owner, status, signal)) {
          await this.#options.sessions.updateMetadata(key, {}, { remove: [pendingNotice], expectedGeneration: generation, signal });
          return;
        }
      } catch {
        if (signal.aborted) return;
      }
      await delay(250, undefined, { signal, ref: false });
    }
  }

  resumeSummary(owner: SubagentOwner, id: string): Promise<void> {
    if (this.#closed || !this.#options.announce) throw unavailable();
    if (this.#summaryRetries.has(id)) throw new GatewayReadError(409, 'Subagent summary recovery is already running');
    const controller = new AbortController();
    const task = this.#resumeSummary(owner, id, controller.signal).finally(() => this.#summaryRetries.delete(id));
    this.#summaryRetries.set(id, { key: owner.key, controller, task });
    return task;
  }

  async #resumeSummary(owner: SubagentOwner, id: string, signal: AbortSignal): Promise<void> {
    const status = await this.check(owner, id);
    const key = subagentKey(id), child = await this.#options.sessions.readHeader(key, signal);
    if (!child || child.metadata[pendingNotice] !== true || child.metadata.parent_session_key !== owner.key ||
        child.metadata.parent_generation !== owner.generation || activeSubagentStates.has(status.state)) throw unavailable();
    if (!await this.#options.announce!(owner, status, signal, true)) throw new GatewayReadError(409, 'Subagent summary is not ready for confirmed recovery');
    await this.#options.sessions.updateMetadata(key, {}, { remove: [pendingNotice], expectedGeneration: child.generation, signal });
  }

  #owned(id: string, owner: SubagentOwner): Task | undefined {
    if (!isSubagentId(id)) throw unavailable();
    const task = this.#tasks.get(id);
    if (task && (task.owner.key !== owner.key || task.owner.generation !== owner.generation)) throw unavailable();
    return task;
  }
  async #ownerIsCurrent(owner: SubagentOwner): Promise<boolean> {
    const header = await this.#options.sessions.readHeader(owner.key);
    return owner.durable ? automationSessionGeneration(header) === owner.generation : header?.generation === owner.generation;
  }
  async check(owner: SubagentOwner, id: string): Promise<SubagentStatus> {
    if (!await this.#ownerIsCurrent(owner)) throw unavailable();
    const task = this.#owned(id, owner);
    if (task && (!task.owner.durable || activeSubagentStates.has(task.status.state))) return structuredClone(task.status);
    if (!owner.durable) throw unavailable();
    const child = await this.#options.sessions.readHeader(subagentKey(id));
    const metadata = child?.metadata;
    if (!metadata || metadata.parent_session_key !== owner.key || metadata.parent_generation !== owner.generation) throw unavailable();
    const status = taskSnapshot(metadata, id);
    if (!status) throw unavailable();
    return status;
  }
  async list(owner: SubagentOwner, window?: { turns: readonly string[]; tracked: readonly string[] }): Promise<SubagentStatus[]> {
    if (!await this.#ownerIsCurrent(owner)) return [];
    const live = [...this.#tasks.values()].filter(task => task.owner.key === owner.key &&
      task.owner.generation === owner.generation && activeSubagentStates.has(task.status.state)).map(task => structuredClone(task.status));
    if (!owner.durable) return live;
    const clauses: string[] = [], parameters: (string | number)[] = [owner.key, owner.generation];
    if (window?.turns.length) {
      clauses.push("json_extract(metadata,'$.subagent_task.origin_turn_id') IN (" + window.turns.map(() => '?').join(',') + ')');
      parameters.push(...window.turns);
    }
    if (window?.tracked.length) {
      clauses.push('key IN (' + window.tracked.map(() => '?').join(',') + ')');
      parameters.push(...window.tracked.map(subagentKey));
    }
    if (window && !clauses.length) return live;
    const rows = await this.#options.sessions.snapshot(async snapshot => {
      const [parent] = await snapshot.all('SELECT generation FROM sessions WHERE key=?', [owner.key]);
      if (parent?.generation !== owner.generation) return null;
      return snapshot.all(`
        SELECT key,metadata FROM sessions WHERE json_extract(metadata,'$.session_type')='subagent'
        AND json_extract(metadata,'$.parent_session_key')=? AND json_extract(metadata,'$.parent_generation')=?
        ${clauses.length ? 'AND (' + clauses.join(' OR ') + ')' : ''}
        ORDER BY json_extract(metadata,'$.subagent_task.created_at') DESC LIMIT ?
      `, [...parameters, window ? 1000 : maxRetained]);
    });
    if (!rows) return [];
    const known = new Set(live.map(task => task.task_id));
    return [...live, ...rows.flatMap(row => { const value = taskRow(row); return value && !known.has(value.id) ? [value.status] : []; })];
  }
  async send(owner: SubagentOwner, id: string, text: string): Promise<ConfigObject> {
    if (!await this.#ownerIsCurrent(owner)) throw unavailable();
    const task = this.#owned(id, owner);
    if (!task || !['queued', 'running'].includes(task.status.state)) throw unavailable();
    if (!text.trim() || Buffer.byteLength(text) > 8192 || task.inbox.length >= maxInbox ||
        Object.keys(task.status.receipts).length >= maxMessages) throw new GatewayReadError(409, 'subagent message is empty or exceeds the task queue limit');
    const receipt = randomUUID();
    task.inbox.push({ id: receipt, text });
    task.status.receipts[receipt] = 'accepted';
    await this.#observe(task);
    return { task_id: id, message_id: receipt, status: 'accepted' };
  }
  #requestStop(task: Task): void {
    if (!['queued', 'running'].includes(task.status.state)) return;
    const queued = task.status.state === 'queued';
    task.status.state = task.status.phase = 'stopping';
    task.controller.abort(new Error('Subagent cancelled'));
    if (queued) {
      const index = this.#queue.indexOf(task);
      if (index !== -1) this.#queue.splice(index, 1);
      task.execution = this.#finish(task);
      void task.execution.catch(() => {});
    } else void this.#observe(task).catch(() => {});
  }
  async #waitForCancellation(task: Task): Promise<void> {
    const stop = new AbortController();
    try {
      const timeout = delay(5000, false, { signal: stop.signal, ref: false });
      await Promise.race([task.done, timeout]);
    } finally { stop.abort(); }
  }
  async cancel(owner: SubagentOwner, id: string): Promise<SubagentStatus> {
    if (!await this.#ownerIsCurrent(owner)) throw unavailable();
    const task = this.#owned(id, owner);
    if (!task) return this.check(owner, id);
    this.#requestStop(task);
    await this.#waitForCancellation(task);
    return structuredClone(task.status);
  }
  async cancelParent(key: string): Promise<void> {
    const tasks = [...this.#tasks.values()].filter(task => task.owner.key === key);
    for (const task of tasks) { task.suppressNotice = true; this.#requestStop(task); }
    const notices = [...this.#notices].filter(([, notice]) => notice.key === key);
    const summaries = [...this.#summaryRetries.values()].filter(notice => notice.key === key);
    for (const [, notice] of notices) notice.controller.abort();
    for (const summary of summaries) summary.controller.abort();
    await Promise.allSettled([...tasks.map(task => task.execution ?? task.done), ...notices.map(([, notice]) => notice.task), ...summaries.map(notice => notice.task)]);
    const cancelled = new Map(notices.map(([id, notice]) => [subagentKey(id), notice.childGeneration]));
    for (const { child } of tasks) if (child) cancelled.set(child.key, child.generation);
    for (const [childKey, generation] of cancelled) {
      const child = await this.#options.sessions.readHeader(childKey);
      if (child?.generation === generation && child.metadata[pendingNotice] === true) {
        await this.#options.sessions.updateMetadata(childKey, {}, { remove: [pendingNotice], expectedGeneration: generation });
      }
    }
  }
  async close(): Promise<void> {
    this.#closed = true;
    const tasks = [...this.#tasks.values()];
    for (const task of tasks) { task.suppressNotice = true; this.#requestStop(task); }
    await Promise.allSettled([...tasks.map(task => task.execution ?? task.done), ...this.#admissions]);
    const notices = [...this.#notices.values(), ...this.#summaryRetries.values()];
    for (const notice of notices) notice.controller.abort();
    await Promise.allSettled(notices.map(notice => notice.task));
    this.#detach();
  }
}
