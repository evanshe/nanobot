import { channelBoundRoute } from './channel-route.ts';
import type { ChannelAutomationRoute, ChannelAvailability } from './channel-route.ts';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RuntimeAdmission } from '../bus/admission.ts';
import { AsyncQueue } from '../bus/queue.ts';
import { AgentLoopCancellation } from '../agent/loop.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { automationMessage, boundAutomation } from './automation-models.ts';
import type { AutomationJob } from './automation-models.ts';
import { isAutomationDeadline, nextAutomationRun } from './automation-schedule.ts';
import type { AutomationStorage } from './automation-storage.ts';
import { GatewayReadError, websocketSessionKey } from './reads.ts';

export type AutomationTurn = {
  key: string; generation: string; id: string; kind: 'cron' | 'local_trigger';
  label: string; prompt: string; history: string;
  beforeSubmit?: (signal: AbortSignal) => Promise<void>;
  destination?: ChannelAutomationRoute;
};
export class AutomationTurnFailure extends Error {
  constructor(reason: 'empty_final_response' | 'max_iterations') {
    super(reason === 'empty_final_response' ? 'Automation ended without a final response.' : 'Automation reached its iteration limit without a final response.');
  }
}
export type SubmitAutomation = (turn: AutomationTurn, signal: AbortSignal) => Promise<string>;
// The binding owns its wait; it receives an execution slot only on admission.
export class AutomationExecutionSlots {
  readonly #available = new AsyncQueue<void>();
  constructor() {
    for (let slot = 0; slot < 16; slot++) this.#available.putNowait(undefined);
  }
  async submit(submit: SubmitAutomation, turn: AutomationTurn, signal: AbortSignal): Promise<string> {
    let acquired = false;
    try {
      return await submit({ ...turn, beforeSubmit: async readySignal => {
        await this.#available.get(readySignal);
        acquired = true;
        await turn.beforeSubmit?.(readySignal);
      } }, signal);
    } finally {
      if (acquired) this.#available.putNowait(undefined);
    }
  }
}
type Claim = { run_id: string; job_id: string; session_key: string; started_at_ms: number; due_at_ms: number | null; schedule: ConfigObject };
type Audit = { status: 'ok' | 'error' | 'skipped'; completed_at_ms: number; response?: string; error?: string };
type Outcome = { claim: Claim; base: ConfigObject; audit: Audit };
type Active = { controller: AbortController; task: Promise<void> };
const maxAuditBytes = 1024 * 1024;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function asClaim(raw: ConfigObject | null, jobId: string): Claim | null {
  if (raw === null) return null;
  if (typeof raw.run_id !== 'string' || !/^[a-f0-9]{32,64}$/.test(raw.run_id) ||
      raw.job_id !== jobId || typeof raw.session_key !== 'string' || !/^[a-z_]+(?:\.[a-zA-Z0-9_-]+)?:[^\x00\r\n]{1,1024}$/u.test(raw.session_key) ||
      typeof raw.started_at_ms !== 'number' || !Number.isSafeInteger(raw.started_at_ms) ||
      raw.due_at_ms !== null && (typeof raw.due_at_ms !== 'number' || !Number.isSafeInteger(raw.due_at_ms)) ||
      !object(raw.schedule)) throw new Error('Invalid cron execution claim');
  return { run_id: raw.run_id, job_id: jobId, session_key: raw.session_key,
    started_at_ms: raw.started_at_ms, due_at_ms: raw.due_at_ms, schedule: raw.schedule };
}

function asAudit(raw: ConfigObject | null, claim: Claim): Audit | null {
  if (!raw) return null;
  if (raw.run_id !== claim.run_id || raw.job_id !== claim.job_id || raw.session_key !== claim.session_key) throw new Error('Invalid cron audit correlation');
  if (raw.status === 'queued') return null;
  if ((raw.status !== 'ok' && raw.status !== 'error' && raw.status !== 'skipped') ||
      typeof raw.completed_at_ms !== 'number' || !Number.isSafeInteger(raw.completed_at_ms)) throw new Error('Invalid cron audit outcome');
  return { status: raw.status, completed_at_ms: raw.completed_at_ms,
    ...(typeof raw.response === 'string' ? { response: raw.response } : {}),
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}) };
}

function validTarget(job: AutomationJob, external?: ChannelAvailability): job is AutomationJob & { payload: { session_key: string; session_generation: string; message: string } } {
  const { session_key: key, origin_channel: channel, origin_chat_id: chat, session_generation: generation, message } = job.payload;
  return boundAutomation(job) && typeof key === 'string' && typeof generation === 'string' && !!generation && automationMessage(message) &&
    (websocketSessionKey(key) && channel === 'websocket' && key === 'websocket:' + chat || channelBoundRoute(job.payload, external) !== null);
}

export class GatewayCron {
  readonly #files: AutomationStorage;
  readonly #admission: RuntimeAdmission;
  readonly #submit: SubmitAutomation;
  readonly #render: (message: string) => string;
  readonly #generation: (key: string) => Promise<string | null>;
  readonly #now: () => number;
  readonly #external?: ChannelAvailability;
  readonly #active = new Map<string, Active>();
  readonly #slots = new AutomationExecutionSlots();
  readonly #unpublished = new Map<string, Outcome>();
  readonly #abort = new AbortController();
  #timer?: NodeJS.Timeout;
  #ticking?: Promise<void>;
  constructor(files: AutomationStorage, admission: RuntimeAdmission, submit: SubmitAutomation,
    render: (message: string) => string, generation: (key: string) => Promise<string | null>, now = Date.now, external?: ChannelAvailability) {
    this.#files = files;
    this.#admission = admission;
    this.#submit = submit;
    this.#render = render;
    this.#generation = generation;
    this.#now = now;
    this.#external = external;
  }

  pending(id: string): boolean { return this.#active.has(id) || this.#unpublished.has(id); }
  cancel(id: string): void { this.#active.get(id)?.controller.abort(new AgentLoopCancellation('Automation cancelled', false)); }
  #claimPath(jobId: string): string { return join(this.#files.cronRoot, 'execution', digest(jobId) + '.json'); }
  #auditPath(id: string): string { return join(this.#files.cronRoot, 'runs', id + '.json'); }

  async start(): Promise<void> {
    await this.#files.cronTransaction(async (jobs, save) => {
      for (const job of [...jobs]) await this.#recover(job, jobs, save);
      const now = this.#now();
      let changed = false;
      for (const job of jobs) {
        if (!job.enabled) continue;
        if (boundAutomation(job) && !automationMessage(job.payload.message)) {
          job.enabled = false;
          job.state.next_run_at_ms = null;
          job.state.last_status = 'error';
          job.state.last_error = 'Automation message must have 1 to 32,000 characters.';
          changed = true;
          continue;
        }
        if (!validTarget(job, this.#external)) continue;
        const due = job.state.next_run_at_ms;
        const next = job.schedule.kind === 'every' && due !== null && due > now &&
          due - now <= (job.schedule.every_ms ?? 0) ? due : nextAutomationRun(job.schedule, now);
        if (next === null && job.schedule.kind !== 'at') {
          job.enabled = false;
          job.state.last_status = 'error';
          job.state.last_error = 'Automation schedule has no supported next run.';
          changed = true;
        }
        if (due !== next) { job.state.next_run_at_ms = next; changed = true; }
      }
      if (changed) await save();
    });
    this.wake();
  }

  wake(delay = 0): void {
    if (this.#abort.signal.aborted) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      if (this.#ticking) return;
      const task = this.#tick();
      this.#ticking = task;
      void task.finally(() => { if (this.#ticking === task) this.#ticking = undefined; }).catch(() => {});
    }, delay);
    this.#timer.unref();
  }

  async #tick(): Promise<void> {
    let delay = 2000;
    try {
      await this.#admission.waitUntilOpen(this.#abort.signal);
      await this.#admission.withActivity(() => this.#files.cronTransaction(async (jobs, save) => {
        for (const [id, result] of this.#unpublished) {
          this.#abort.signal.throwIfAborted();
          if (this.#active.has(id)) continue;
          try { await this.#publish(result, jobs, save); this.#unpublished.delete(id); }
          catch { delay = 2000; }
        }
        for (const job of [...jobs]) {
          this.#abort.signal.throwIfAborted();
          if (!job.enabled || !validTarget(job, this.#external) || this.pending(job.id)) continue;
          const due = job.state.next_run_at_ms;
          if (due === null) continue;
          if (due > this.#now()) { delay = Math.min(delay, due - this.#now()); continue; }
          if (await this.#recover(job, jobs, save)) continue;
          if (await this.#generation(job.payload.session_key) !== job.payload.session_generation) {
            job.enabled = false;
            job.state.next_run_at_ms = null;
            job.state.last_status = 'error';
            job.state.last_error = 'Bound session is unavailable.';
            await save();
            continue;
          }
          await this.#begin(job);
        }
      }));
    } catch { if (!this.#abort.signal.aborted) console.warn('Could not advance the private cron schedule.'); }
    finally { this.wake(Math.max(25, delay)); }
  }

  async run(job: AutomationJob, jobs: AutomationJob[], save: () => Promise<void>, request?: string): Promise<void> {
    if (!job.enabled) throw new GatewayReadError(409, 'automation is disabled');
    if (!validTarget(job, this.#external) || await this.#generation(job.payload.session_key) !== job.payload.session_generation) throw new GatewayReadError(409, 'automation target is unavailable in this pilot');
    if (this.pending(job.id)) throw new GatewayReadError(409, 'automation is already running');
    const runId = request ? digest('manual\0' + job.id + '\0' + request) : undefined;
    if (await this.#recover(job, jobs, save) && !jobs.includes(job)) return;
    if (runId && await this.#files.readObject(this.#auditPath(runId), maxAuditBytes)) return;
    await this.#begin(job, runId);
  }

  async #begin(job: AutomationJob & { payload: { session_key: string; session_generation: string; message: string } }, runId = randomUUID().replaceAll('-', '')): Promise<void> {
    this.#abort.signal.throwIfAborted();
    const release = this.#admission.activity();
    try {
      const started = Math.max(this.#now(), (job.state.last_run_at_ms ?? -1) + 1);
      if (!isAutomationDeadline(started)) throw new GatewayReadError(409, 'automation run timestamp exceeds the supported date range');
      const claim: Claim = { run_id: runId, job_id: job.id, session_key: job.payload.session_key,
        started_at_ms: started,
        due_at_ms: job.state.next_run_at_ms, schedule: { ...job.schedule } };
      const prompt = this.#render(job.payload.message);
      const generation = job.payload.session_generation;
      const base = { ...claim, job_name: job.name, rendered_prompt: prompt, prompt_vars: { message: job.payload.message },
        prompt_ref: { id: 'cron.agent_turn.reminder', version: 1, sha256: digest(prompt) } };
      // A restart can reconcile this claim without submitting model input again.
      await this.#files.write(this.#claimPath(job.id), claim, 16_384);
      await this.#files.write(this.#auditPath(runId), { ...base, status: 'queued' }, maxAuditBytes);
      const controller = new AbortController();
      const destination = channelBoundRoute(job.payload, this.#external) ?? undefined;
      const turn: AutomationTurn = { key: claim.session_key, generation, destination,
        id: 'cron:' + runId, kind: 'cron', label: job.name, prompt, history: 'Scheduled cron job triggered: ' + job.name + '\n\n' + job.payload.message };
      const task = this.#execute(turn, claim, base, AbortSignal.any([controller.signal, this.#abort.signal]))
        .catch(() => console.warn('Could not record the private cron result.'))
        .finally(() => { release(); this.#active.delete(job.id); this.wake(); });
      this.#active.set(job.id, { controller, task });
    } catch (error) { release(); throw error; }
  }

  async #execute(turn: AutomationTurn, claim: Claim, base: ConfigObject, signal: AbortSignal): Promise<void> {
    let audit: Audit;
    try { const response = (await this.#slots.submit(this.#submit, turn, signal)).slice(0, 64_000); audit = { status: 'ok', response, completed_at_ms: this.#now() }; }
    catch (error) {
      const unavailable = error instanceof GatewayReadError && error.status === 404;
      audit = { status: unavailable ? 'skipped' : 'error', completed_at_ms: this.#now(),
        error: signal.aborted || error instanceof Error && error.name === 'AbortError' ? 'Automation cancelled.' :
          unavailable ? 'Bound session is unavailable.' : error instanceof AutomationTurnFailure || error instanceof GatewayReadError && error.status === 503 ? error.message : 'Automation turn failed.' };
    }
    const result = { claim, base, audit };
    try { await this.#files.cronTransaction((jobs, save) => this.#publish(result, jobs, save)); }
    catch (error) { this.#unpublished.set(claim.job_id, result); throw error; }
  }

  async #publish({ claim, base, audit }: Outcome, jobs: AutomationJob[], save: () => Promise<void>): Promise<void> {
    // Publish the known outcome before updating the job and retiring its claim.
    await this.#files.write(this.#auditPath(claim.run_id), { ...base, ...audit }, maxAuditBytes);
    await this.#finish(claim, audit, jobs, save);
    await this.#files.remove(this.#claimPath(claim.job_id));
  }

  async #recover(job: AutomationJob, jobs: AutomationJob[], save: () => Promise<void>): Promise<boolean> {
    const path = this.#claimPath(job.id);
    const claim = asClaim(await this.#files.readObject(path, 16_384), job.id);
    if (!claim) return false;
    const auditPath = this.#auditPath(claim.run_id), original = await this.#files.readObject(auditPath, maxAuditBytes);
    let audit = asAudit(original, claim);
    if (!audit) {
      audit = { status: 'error', completed_at_ms: this.#now(), error: 'Automation interrupted before its outcome could be confirmed.' };
      await this.#files.write(auditPath, { ...original, ...claim, ...audit }, maxAuditBytes);
    }
    await this.#finish(claim, audit, jobs, save);
    await this.#files.remove(path);
    return true;
  }

  async #finish(claim: Claim, audit: Audit, jobs: AutomationJob[], save: () => Promise<void>): Promise<void> {
    const job = jobs.find(job => job.id === claim.job_id);
    if (!job || job.state.run_history.some(run => run.run_id === claim.run_id)) return;
    const sameOccurrence = isDeepStrictEqual(job.schedule, claim.schedule) && job.state.next_run_at_ms === claim.due_at_ms;
    const state = job.state;
    state.last_run_at_ms = claim.started_at_ms;
    state.last_status = audit.status;
    state.last_error = audit.error ?? null;
    job.updated_at_ms = Math.max(job.updated_at_ms, audit.completed_at_ms);
    state.run_history = [...state.run_history, { run_at_ms: claim.started_at_ms, status: audit.status,
      error: audit.error ?? null, duration_ms: Math.max(0, audit.completed_at_ms - claim.started_at_ms),
      run_id: claim.run_id, session_key: claim.session_key }].slice(-20);
    if (job.enabled && sameOccurrence) {
      if (job.schedule.kind === 'at') {
        if (job.delete_after_run) jobs.splice(jobs.indexOf(job), 1);
        else { job.enabled = false; state.next_run_at_ms = null; }
      } else {
        state.next_run_at_ms = nextAutomationRun(job.schedule, audit.completed_at_ms);
        if (state.next_run_at_ms === null) job.enabled = false;
      }
    }
    await save();
  }

  async close(): Promise<void> {
    this.#abort.abort(new AgentLoopCancellation('Gateway shutdown', false));
    clearTimeout(this.#timer);
    await this.#ticking;
    await Promise.allSettled([...this.#active.values()].map(run => run.task));
  }
}
