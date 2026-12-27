import { channelBoundRoute, channelNotificationMetadata } from './channel-route.ts';
import type { ChannelAutomationRoute, ChannelAvailability } from './channel-route.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import type { SessionState } from '../session/state.ts';
import { hiddenHistory, messagePreview, metadataTitle } from '../session/records.ts';
import { sessionHandleForName } from '../session/handles.ts';
import { WorkspaceScopeResolver } from '../security/workspace.ts';
import type { WorkspaceDefaults } from '../security/workspace.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { GatewayReadError, websocketSessionKey } from './reads.ts';
import { automationResult } from './automation-results.ts';
import { AutomationStorage } from './automation-storage.ts';
import { automationBindingRevision, automationMessage, automationSessionGeneration, boundAutomation } from './automation-models.ts';
import type { RuntimeAdmission } from '../bus/admission.ts';
import { GatewayCron } from './cron.ts';
import { GatewayLocalTriggers } from './local-triggers.ts';
import type { SubmitAutomation } from './cron.ts';
import { cronReminderPrompt } from '../agent/context.ts';
import type { AutomationSchedule } from './automation-schedule.ts';
import type { AutomationJob, AutomationTrigger } from './automation-models.ts';
import { isAutomationDeadline, nextAutomationRun, parseAutomationSchedule, validateAutomationSchedule } from './automation-schedule.ts';
const webuiKey = (value: Json | undefined): value is string => typeof value === 'string' && value.startsWith('websocket:') && !!value.slice(10);
type Chat = { public: ConfigObject; key: string; channel: string; chatId: string; metadata: ConfigObject; available: boolean };
/** Persisted automation administration only. Execution remains separately gated by its engine capability. */
export class GatewayAutomations {
  readonly #files: AutomationStorage; readonly #sessions: SessionState; readonly #scopes: WorkspaceScopeResolver; readonly #now: () => number; readonly #external?: ChannelAvailability; readonly #cron?: GatewayCron; readonly #localTriggers?: GatewayLocalTriggers; readonly #profile?: string;
  constructor(options: {
    configRoot: string; workspaceRoot: string; authorize: (path: string) => Promise<void>;
    sessions: SessionState; defaults: WorkspaceDefaults; now?: () => number;
    cron?: { admission: RuntimeAdmission; submit: SubmitAutomation; external?: ChannelAvailability };
    localTriggers?: { admission: RuntimeAdmission; submit: SubmitAutomation; profile?: string };
  }) {
    this.#files = new AutomationStorage(options.configRoot, options.workspaceRoot, options.authorize, options.now, Boolean(options.localTriggers), !options.cron || Boolean(options.localTriggers));
    this.#sessions = options.sessions;
    this.#scopes = new WorkspaceScopeResolver(options.defaults);
    this.#now = options.now ?? Date.now;
    this.#external = options.cron?.external;
    const generation = (key: string) => this.#boundGeneration(key);
    if (options.cron) this.#cron = new GatewayCron(this.#files, options.cron.admission, options.cron.submit, cronReminderPrompt, generation, this.#now, this.#external);
    if (options.localTriggers) {
      this.#localTriggers = new GatewayLocalTriggers(this.#files, options.localTriggers.admission, options.localTriggers.submit, generation);
      this.#profile = options.localTriggers.profile;
    }
  }
  async #boundGeneration(key: string): Promise<string | null> {
    if (!websocketSessionKey(key) && !this.#external?.(key.split(':', 1)[0])) return null;
    return automationSessionGeneration(await this.#sessions.readHeader(key));
  }
  async #requireGeneration(key: string, existing?: Json): Promise<string> {
    const generation = await this.#boundGeneration(key);
    if (!generation || existing && existing !== generation) throw new GatewayReadError(409, 'bound session is unavailable');
    return generation;
  }
  async #origin(channel: Json, chatId: Json, key?: string): Promise<Json> { if (!channel || !chatId) return null; if (channel !== 'websocket') return { channel, title: '', preview: '' }; const sessionKey = key || `${channel}:${chatId}`, session = await this.#sessions.read(sessionKey); let preview = '', fallback = ''; for (const message of session?.messages ?? []) { if (hiddenHistory(message)) continue; const text = messagePreview(message); if (!text) continue; if (message.role === 'user') { preview = text; break; } if (!fallback && message.role === 'assistant') fallback = text; } return { session_key: sessionKey, channel, chat_id: chatId, title: session ? metadataTitle(session.metadata) : '', preview: preview || fallback }; }
  async #row(job: AutomationJob | AutomationTrigger, details = true): Promise<ConfigObject> {
    const trigger = 'session_key' in job, command = this.triggerCommand(job.id), state = trigger ? { next_run_at_ms: null, last_status: job.last_status, pending: this.#localTriggers?.pending(job.id) ?? false } : { next_run_at_ms: job.state.next_run_at_ms, last_status: job.state.last_status, pending: this.#cron?.pending(job.id) ?? false }, row: ConfigObject = { id: job.id, name: job.name, enabled: job.enabled, ...(trigger ? { kind: 'local_trigger' } : {}), schedule: trigger ? { kind: 'local', at_ms: null, every_ms: null, expr: null, tz: null } : { ...job.schedule }, payload: trigger ? { kind: 'local_trigger', message: job.last_message || command, command } : { message: job.payload.message }, state };
    if (!details) return row;
    row.protected = !trigger && job.payload.kind === 'system_event'; row.delete_after_run = !trigger && job.delete_after_run; row.created_at_ms = job.created_at_ms; row.updated_at_ms = job.updated_at_ms;
    if (trigger) { Object.assign(state, { last_run_at_ms: job.last_run_at_ms, last_error: job.last_error, run_history: job.run_history.slice(-5).map(run => ({ run_at_ms: run.run_at_ms, status: run.status, duration_ms: 0, error: run.error })) }); row.origin = await this.#origin(job.channel, job.chat_id, job.session_key); row.trigger = { id: job.id, command }; }
    else { (row.payload as ConfigObject).kind = job.payload.kind; Object.assign(state, { last_run_at_ms: job.state.last_run_at_ms, last_error: job.state.last_error, run_history: job.state.run_history.slice(-5).map(run => { const key = run.session_key || job.payload.session_key || ''; return { run_at_ms: run.run_at_ms, status: run.status, duration_ms: run.duration_ms, error: run.error, webui_session_key: webuiKey(key) ? key : null }; }) }); row.origin = await this.#origin(job.payload.origin_channel, job.payload.origin_chat_id); if (boundAutomation(job)) row.chat_binding_revision = automationBindingRevision(job); }
    return row;
  }
  async #payload(jobs: AutomationJob[], triggers: AutomationTrigger[], key?: string, details = true): Promise<ConfigObject> { const sortedJobs = [...jobs].sort((a, b) => (a.state.next_run_at_ms || Infinity) - (b.state.next_run_at_ms || Infinity)), sortedTriggers = [...triggers].sort((a, b) => b.updated_at_ms - a.updated_at_ms || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)), selected: (AutomationJob | AutomationTrigger)[] = [...sortedJobs.filter(job => key === undefined || boundAutomation(job) && job.payload.session_key === key), ...sortedTriggers.filter(job => key === undefined || job.session_key === key)]; return { jobs: await Promise.all(selected.map(job => this.#row(job, details))) }; }
  payload(key?: string, details = true): Promise<ConfigObject> { return this.#files.transaction((jobs, triggers) => this.#payload(jobs, triggers, key, details)); }
  async #chats(job: AutomationJob): Promise<Chat[]> {
    const p = job.payload; if (typeof p.session_key !== 'string' || typeof p.origin_channel !== 'string' || !p.session_key.startsWith(p.origin_channel + ':') || ['cli', 'system'].includes(p.origin_channel)) return []; const source = await this.#scopes.forTurn(p.origin_channel, p.origin_metadata, await this.#sessions.readMetadata(p.session_key)), names = await this.#sessions.ensureSessionHandles(), rows = await this.#sessions.listSessions(), result: Chat[] = [];
    for (const [key, name] of names) { const metadata = await this.#sessions.readMetadata(key) ?? {}; let channel: string, chatId: string, routeMetadata: ConfigObject = {}, available = webuiKey(key); if (available) [channel, chatId] = [key.slice(0, 9), key.slice(10)]; else { const route = metadata._compaction_route; if (!object(route) || typeof route.channel !== 'string' || typeof route.chat_id !== 'string' || !route.chat_id || !key.startsWith(route.channel + ':') || ['cli', 'system', 'websocket'].includes(route.channel) || key !== p.session_key) continue; channel = route.channel; chatId = route.chat_id; /* No external channel is running in this isolated composition. The current target remains visible as unavailable. */ }
      const scope = await this.#scopes.forTurn(channel, {}, metadata); if (!isDeepStrictEqual(source.metadata(), scope.metadata())) continue; const handle = sessionHandleForName(key, name), row = rows.find(row => row.key === key), preview = typeof row?.preview === 'string' ? stripPythonWhitespace(row.preview).replace(/\s+/g, ' ') : '', title = metadataTitle(metadata) || ([...preview].length > 60 ? [...preview].slice(0, 59).join('') + '…' : preview) || '@' + name; result.push({ public: { id: handle.id, title, channel, ...!available ? { unavailable: true } : {} }, key, channel, chatId, metadata: routeMetadata, available }); }
    const titles = new Map<string, number>(); for (const chat of result) titles.set(String(chat.public.title), (titles.get(String(chat.public.title)) ?? 0) + 1); for (const chat of result) if (titles.get(String(chat.public.title))! > 1) chat.public.title += ' · @' + names.get(chat.key); return result;
  }
  result(query: URLSearchParams): Promise<ConfigObject> { return this.#files.transaction((jobs, triggers) => automationResult(this.#files, jobs, triggers, query)); }
  chats(query: URLSearchParams): Promise<ConfigObject> { return this.#files.transaction(async jobs => { const job = jobs.find(job => job.id === query.get('id')); if (!job || !boundAutomation(job)) throw new GatewayReadError(404, 'automation has no movable chat'); const chats = await this.#chats(job); return { revision: automationBindingRevision(job), current: chats.find(chat => chat.key === job.payload.session_key)?.public ?? null, chats: chats.map(chat => chat.public) }; }); }
  get cronSupported(): boolean { return Boolean(this.#cron); }
  async start(): Promise<void> { await this.#cron?.start(); this.#localTriggers?.wake(); }

  triggerCommand(id: string): string {
    const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    return 'nanobot trigger ' + (this.#profile ? '--pilot-profile ' + quote(this.#profile) + ' ' : '') + (this.#profile && !/^trg_[A-Z2-9]{8}$/.test(id) ? quote(id) : id) + ' "message"';
  }

  createTrigger(key: string, generation: string, name: string, receipt: string, signal: AbortSignal): Promise<AutomationTrigger> {
    if (!this.#localTriggers) throw new GatewayReadError(501, 'local trigger creation is unavailable');
    return this.#localTriggers.create(key, generation, name, receipt, signal);
  }

  async createCron(input: { key: string; generation: string; name: string; message: string; schedule: AutomationSchedule; signal?: AbortSignal; destination?: ChannelAutomationRoute }): Promise<AutomationJob> {
    if (!this.#cron) throw new GatewayReadError(501, 'automation execution is unavailable');
    const { key, generation, name, message, schedule, destination } = input;
    const external = destination && this.#external?.(destination.channel) && key.startsWith(destination.channel + ':') && destination.chatId ? destination : null;
    const now = this.#now(), error = validateAutomationSchedule(schedule, now);
    if (error) throw new GatewayReadError(400, error);
    if ((!websocketSessionKey(key) && !external) || !automationMessage(message) || name.length > 120) throw new GatewayReadError(400, 'invalid bound automation');
    return this.#files.transaction(async (jobs, _triggers, save) => {
      const header = await this.#sessions.readHeader(key);
      if (!header?.policy.persist || header.generation !== generation || header.metadata._webui_preset_draft ||
          header.metadata.session_type !== undefined && header.metadata.session_type !== 'conversation') throw new GatewayReadError(404, 'bound session is unavailable');
      if (jobs.length >= 2_000) throw new GatewayReadError(503, 'automation capacity exceeded');
      let id: string;
      do { id = randomUUID().slice(0, 8); } while (jobs.some(job => job.id === id));
      const job: AutomationJob = {
        id, name, enabled: true, schedule,
        payload: { kind: 'agent_turn', message, deliver: false, channel: null, to: null, channel_meta: {},
          session_key: key, session_generation: generation, origin_channel: external ? external.channel : 'websocket', origin_chat_id: external ? external.chatId : key.slice(10),
          origin_metadata: external ? { ...channelNotificationMetadata(external.channel, external.metadata), _typescript_channel_delivery: true } : {}, binding_version: 0 },
        state: { next_run_at_ms: nextAutomationRun(schedule, now), last_run_at_ms: null, last_status: null, last_error: null, run_history: [] },
        created_at_ms: now, updated_at_ms: now, delete_after_run: schedule.kind === 'at',
      };
      input.signal?.throwIfAborted();
      jobs.push(job);
      await save('cron');
      this.#cron!.wake();
      return job;
    });
  }

  async #scopedCronJobs(jobs: AutomationJob[], key: string, generation?: string): Promise<AutomationJob[]> {
    if (generation !== undefined && await this.#boundGeneration(key) !== generation) return [];
    return jobs.filter(job => job.payload.session_key === key && boundAutomation(job) &&
      (generation === undefined || job.payload.session_generation === generation && channelBoundRoute(job.payload, this.#external) !== null));
  }

  cronJobs(key: string, generation?: string): Promise<AutomationJob[]> {
    return this.#files.transaction(jobs => this.#scopedCronJobs(jobs, key, generation));
  }

  mutate(action: string, payload: ConfigObject, request?: string, scopedKey?: string, scopedGeneration?: string): Promise<ConfigObject> { return this.#files.transaction(async (jobs, triggers, save) => {
    const id = stripPythonWhitespace(typeof payload.id === 'string' && payload.id || typeof payload.job_id === 'string' && payload.job_id || '');
    if (!id) throw new GatewayReadError(400, 'missing automation id');
    const trigger = triggers.find(job => job.id === id), job = jobs.find(job => job.id === id), current = trigger ?? job;
    if (!current || scopedKey !== undefined && (trigger || !job || !(await this.#scopedCronJobs([job], scopedKey, scopedGeneration)).length)) throw new GatewayReadError(404, 'automation not found');
    if (!trigger && job!.payload.kind === 'system_event') throw new GatewayReadError(403, 'system automation is protected');
    if (!trigger && ['enable', 'run'].includes(action) && !boundAutomation(job!)) throw new GatewayReadError(409, 'automation has no linked chat');
    if (action === 'run') {
      if (trigger || !this.#cron) throw new GatewayReadError(trigger ? 409 : 501, trigger ? 'local trigger requires a CLI message' : 'automation execution requires webui.automation-execution.v1');
      await this.#cron.run(job!, jobs, () => save('cron'), request);
      return this.#payload(jobs, triggers);
    }
    if (action === 'enable' || action === 'disable') {
      if (action === 'enable' && trigger && this.#localTriggers) {
        if (trigger.channel !== 'websocket' || trigger.session_key !== 'websocket:' + trigger.chat_id) throw new GatewayReadError(409, 'local trigger target is unavailable in this pilot');
        trigger.session_generation = await this.#requireGeneration(trigger.session_key, trigger.session_generation);
      } else if (action === 'enable' && !trigger && this.#cron) {
        const key = job!.payload.session_key;
        if (typeof key !== 'string' || !(job!.payload.origin_channel === 'websocket' &&
            key === 'websocket:' + job!.payload.origin_chat_id || channelBoundRoute(job!.payload, this.#external))) throw new GatewayReadError(409, 'automation target is unavailable in this pilot');
        if (!automationMessage(job!.payload.message)) throw new GatewayReadError(400, 'Automation message must have 1 to 32,000 characters.');
        const rule = job!.schedule, error = rule.kind === 'at'
          ? isAutomationDeadline(rule.at_ms) ? null : 'one-time schedule exceeds the supported date range'
          : validateAutomationSchedule(rule, this.#now());
        if (error) throw new GatewayReadError(400, error);
        job!.payload.session_generation = await this.#requireGeneration(key, job!.payload.session_generation);
      }
      current.enabled = action === 'enable';
      current.updated_at_ms = this.#now();
      if (!trigger) job!.state.next_run_at_ms = current.enabled ? nextAutomationRun(job!.schedule, this.#now()) : null;
    }
    else if (action === 'delete') { const list = trigger ? triggers : jobs; list.splice(list.indexOf(current as never), 1); }
    else if (action === 'change_chat') { if (job && object(job.payload.origin_metadata) && job.payload.origin_metadata._typescript_channel_delivery === true) throw new GatewayReadError(403, 'External notifications are bound to their original conversation'); if (this.#cron?.pending(id)) throw new GatewayReadError(409, 'automation_chat_busy'); if (trigger) throw new GatewayReadError(404, 'unknown automation action'); const values = payload.values; if (!object(values) || Object.keys(values).length !== 3 || !['target_id', 'revision', 'message'].every(key => typeof values[key] === 'string')) throw new GatewayReadError(400, 'invalid automation chat payload'); const target = (await this.#chats(job!)).find(chat => chat.public.id === values.target_id); if (!target?.available) throw new GatewayReadError(409, 'automation_chat_unavailable'); if (target.key === job!.payload.session_key) throw new GatewayReadError(400, 'choose a different chat'); if (values.revision !== automationBindingRevision(job!)) throw new GatewayReadError(409, 'automation_chat_conflict'); const message = String(values.message); if (!stripPythonWhitespace(message)) throw new GatewayReadError(409, 'automation_chat_empty'); if (this.#cron && !automationMessage(message)) throw new GatewayReadError(400, 'Automation message must have 1 to 32,000 characters.'); for (const run of job!.state.run_history) if (!run.session_key) run.session_key = job!.payload.session_key; Object.assign(job!.payload, { session_key: target.key, origin_channel: target.channel, origin_chat_id: target.chatId, origin_metadata: target.metadata, binding_version: Number(job!.payload.binding_version) + 1, message }); if (this.#cron) job!.payload.session_generation = await this.#requireGeneration(target.key); job!.updated_at_ms = Math.max(this.#now(), job!.updated_at_ms + 1); }
    else if (action === 'update') { const values = Object.hasOwn(payload, 'values') ? payload.values : {}; if (!object(values)) throw new GatewayReadError(400, 'invalid automation update payload'); const updates: Record<string, string> = {}; for (const key of ['name', ...trigger ? [] : ['message']]) if (Object.hasOwn(values, key)) { if (typeof values[key] !== 'string') throw new GatewayReadError(400, key + ' must be a string'); const value = stripPythonWhitespace(values[key]); if (!value) throw new GatewayReadError(400, key + ' cannot be empty'); if (key === 'message' && this.#cron && !automationMessage(value)) throw new GatewayReadError(400, 'Automation message must have 1 to 32,000 characters.'); updates[key] = value; } if (trigger && (Object.hasOwn(values, 'message') || Object.hasOwn(values, 'schedule'))) throw new GatewayReadError(400, 'local trigger updates only support name'); let changed = false; if (!trigger && Object.hasOwn(values, 'schedule')) { if (!object(values.schedule)) throw new GatewayReadError(400, 'schedule must be an object'); const schedule = parseAutomationSchedule(values.schedule); if (typeof schedule === 'string') throw new GatewayReadError(400, schedule); if (!isDeepStrictEqual(schedule, job!.schedule)) { const error = validateAutomationSchedule(schedule, this.#now()); if (error) throw new GatewayReadError(400, error); job!.schedule = schedule; job!.delete_after_run = schedule.kind === 'at'; changed = true; } } if (updates.name !== undefined) current.name = trigger ? [...updates.name.replace(/[\s\u0085\u001c-\u001f]+/gu, ' ')].slice(0, 120).join('') : updates.name; if (!trigger && updates.message !== undefined) job!.payload.message = updates.message; if (!trigger || Object.keys(updates).length) current.updated_at_ms = this.#now(); if (!trigger) { if (!job!.enabled) job!.state.next_run_at_ms = null; else if (changed) job!.state.next_run_at_ms = nextAutomationRun(job!.schedule, this.#now()); } }
    else throw new GatewayReadError(404, 'unknown automation action'); await save(trigger ? 'trigger' : 'cron'); if (!trigger) { if (action === 'delete') this.#cron?.cancel(id); this.#cron?.wake(); } if (trigger && action === 'delete') { this.#localTriggers?.cancel(id); await this.#files.deleteTriggerDeliveries(id); } return this.#payload(jobs, triggers);
  }); }
  /** Remove linked metadata before deleting its session; no delivery is consumed or replayed. */
  removeForSession(key: string): Promise<void> { return this.#files.transaction(async (jobs, triggers, save) => { const ids = triggers.filter(job => job.session_key === key).map(job => job.id), count = jobs.length; for (let i = jobs.length - 1; i >= 0; i--) if (boundAutomation(jobs[i]) && jobs[i].payload.session_key === key) { this.#cron?.cancel(jobs[i].id); jobs.splice(i, 1); } if (jobs.length !== count) await save('cron'); if (ids.length) { for (let i = triggers.length - 1; i >= 0; i--) if (ids.includes(triggers[i].id)) triggers.splice(i, 1); await save('trigger'); for (const id of ids) { this.#localTriggers?.cancel(id); await this.#files.deleteTriggerDeliveries(id); } } }); }
  async close(): Promise<void> { await Promise.all([this.#cron?.close(), this.#localTriggers?.close()]); await this.#files.close(); }
}
