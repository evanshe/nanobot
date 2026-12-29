import { createHash, randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { AgentLoopCancellation } from '../agent/loop.ts';
import type { RuntimeAdmission } from '../bus/admission.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import type { AutomationTrigger } from './automation-models.ts';
import type { AutomationStorage } from './automation-storage.ts';
import { AutomationExecutionSlots, AutomationTurnFailure } from './cron.ts';
import type { SubmitAutomation } from './cron.ts';
import { GatewayReadError, websocketSessionKey } from './reads.ts';

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const maxMessageBytes = 64_000;
const inboxCapacity = 256;
const auditText = (value: string) => [...value].slice(0, 4000).join('');

type Delivery = { id: string; trigger_id: string; session_key: string; session_generation: string; created_at_ms: number; content: string };
type Terminal = { status: 'ok' | 'error'; response?: string; error?: string };
type Active = { controller: AbortController; task: Promise<void> };
type Bind = (key: string) => Promise<string | null>;

function inboxPath(files: AutomationStorage, item: Delivery): string {
  return join(files.triggerRoot, 'inbox', item.created_at_ms + '-' + item.id + '.json');
}
function auditPath(files: AutomationStorage, item: Delivery): string {
  return join(files.triggerRoot, 'runs', item.id + '.json');
}
function readDelivery(raw: ConfigObject | null, path: string): Delivery | null {
  if (!raw || typeof raw.id !== 'string' || !/^tdl_[a-f0-9]{24}$/.test(raw.id) ||
      typeof raw.created_at_ms !== 'number' || !Number.isSafeInteger(raw.created_at_ms) || raw.created_at_ms < 0 ||
      basename(path) !== raw.created_at_ms + '-' + raw.id + '.json' ||
      typeof raw.trigger_id !== 'string' || !/^trg_[A-Z2-9]{8}$/.test(raw.trigger_id) ||
      typeof raw.session_key !== 'string' || !websocketSessionKey(raw.session_key) ||
      typeof raw.session_generation !== 'string' || !raw.session_generation ||
      typeof raw.content !== 'string' || !stripPythonWhitespace(raw.content) ||
      Buffer.byteLength(raw.content) > maxMessageBytes) return null;
  return { id: raw.id, created_at_ms: raw.created_at_ms, trigger_id: raw.trigger_id,
    session_key: raw.session_key, session_generation: raw.session_generation, content: raw.content };
}
function hasRoute(trigger: AutomationTrigger): boolean {
  return trigger.channel === 'websocket' && trigger.session_key === 'websocket:' + trigger.chat_id && websocketSessionKey(trigger.session_key);
}
function matches(trigger: AutomationTrigger | undefined, item: Delivery): trigger is AutomationTrigger {
  return Boolean(trigger?.enabled && hasRoute(trigger) && trigger.session_key === item.session_key &&
    trigger.session_generation === item.session_generation);
}
function makeAudit(item: Delivery, trigger?: AutomationTrigger): ConfigObject {
  return { kind: 'local_trigger', run_id: item.id, delivery_id: item.id, trigger_id: item.trigger_id,
    session_key: item.session_key, created_at_ms: item.created_at_ms, content: auditText(item.content),
    ...(trigger ? { trigger_name: trigger.name, channel: trigger.channel, chat_id: trigger.chat_id } : {}) };
}

/** A local process may enqueue only into the private profile's explicitly selected trigger store. */
export async function enqueueLocalTrigger(files: AutomationStorage, id: string, content: string, generation: Bind, now = Date.now()): Promise<Delivery> {
  if (!/^trg_[A-Z2-9]{8}$/.test(id) || !stripPythonWhitespace(content)) throw new GatewayReadError(400, 'A trigger ID and non-empty message are required.');
  if (Buffer.byteLength(content) > maxMessageBytes) throw new GatewayReadError(413, 'Trigger message exceeds 64,000 bytes.');
  return files.triggerTransaction(async (triggers, save) => {
    const trigger = triggers.find(item => item.id === id);
    if (!trigger || !hasRoute(trigger)) throw new GatewayReadError(404, 'Local trigger is unavailable.');
    if (!trigger.enabled) throw new GatewayReadError(409, 'Local trigger is disabled.');
    if (!trigger.session_generation || await generation(trigger.session_key) !== trigger.session_generation) throw new GatewayReadError(409, 'Bound session is unavailable.');
    const inbox = await files.files(join(files.triggerRoot, 'inbox'));
    if (inbox.length >= inboxCapacity) throw new GatewayReadError(503, 'Local trigger queue is full.');
    const item: Delivery = { id: 'tdl_' + randomUUID().replaceAll('-', '').slice(0, 24), trigger_id: id,
      session_key: trigger.session_key, session_generation: trigger.session_generation,
      created_at_ms: Math.max(now, trigger.updated_at_ms + 1), content };
    const run = auditPath(files, item), path = inboxPath(files, item);
    try {
      await files.write(run, { ...makeAudit(item, trigger), status: 'queued' });
      trigger.last_message = auditText(content);
      trigger.updated_at_ms = item.created_at_ms;
      await save();
      await files.write(path, item);
    } catch (error) {
      await files.remove(run).catch(() => {});
      throw error;
    }
    return item;
  });
}

export class GatewayLocalTriggers {
  readonly #files: AutomationStorage;
  readonly #admission: RuntimeAdmission;
  readonly #submit: SubmitAutomation;
  readonly #generation: Bind;
  readonly #active = new Map<string, Active>();
  readonly #slots = new AutomationExecutionSlots();
  readonly #unpublished = new Map<string, { item: Delivery; result: Terminal }>();
  readonly #abort = new AbortController();
  #timer?: NodeJS.Timeout;
  #pumping?: Promise<void>;

  constructor(files: AutomationStorage, admission: RuntimeAdmission, submit: SubmitAutomation, generation: Bind) {
    this.#files = files;
    this.#admission = admission;
    this.#submit = submit;
    this.#generation = generation;
  }

  async create(key: string, generation: string, name: string, receipt: string, signal: AbortSignal): Promise<AutomationTrigger> {
    if (!websocketSessionKey(key)) throw new GatewayReadError(404, 'Bound session is unavailable.');
    const label = [...stripPythonWhitespace(name).replace(/[\s\u0085\u001c-\u001f]+/gu, ' ')].slice(0, 120).join('');
    if (!label) throw new GatewayReadError(400, 'Local trigger name is required.');
    return this.#files.triggerTransaction(async (rows, save) => {
      signal.throwIfAborted();
      if (await this.#generation(key) !== generation) throw new GatewayReadError(404, 'Bound session is unavailable.');
      const seed = createHash('sha256').update(key + '\0' + generation + '\0' + receipt).digest();
      const id = 'trg_' + [...seed.subarray(0, 8)].map(value => alphabet[value % alphabet.length]).join('');
      const existing = rows.find(row => row.id === id);
      if (existing) {
        if (existing.session_key === key && existing.session_generation === generation && existing.name === label) return existing;
        throw new GatewayReadError(409, 'Local trigger identifier already exists.');
      }
      if (rows.length >= 2000) throw new GatewayReadError(503, 'Local trigger capacity exceeded.');
      const now = Date.now();
      const trigger: AutomationTrigger = { id, name: label, enabled: true, channel: 'websocket', chat_id: key.slice(10),
        session_key: key, session_generation: generation, sender_id: 'trigger', origin_metadata: {}, created_at_ms: now,
        updated_at_ms: now, last_message: '', last_run_at_ms: null, last_status: null, last_error: null, run_history: [] };
      signal.throwIfAborted();
      rows.push(trigger);
      await save();
      return trigger;
    });
  }

  pending(id: string): boolean { return this.#active.has(id) || this.#unpublished.has(id); }
  cancel(id: string): void { this.#active.get(id)?.controller.abort(new AgentLoopCancellation('Local trigger cancelled', false)); }

  wake(delay = 0): void {
    if (this.#abort.signal.aborted) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      if (this.#pumping) return;
      const task = this.#poll();
      this.#pumping = task;
      void task.finally(() => { if (this.#pumping === task) this.#pumping = undefined; }).catch(() => {});
    }, delay);
    this.#timer.unref();
  }

  async #poll(): Promise<void> {
    try {
      await this.#admission.waitUntilOpen(this.#abort.signal);
      await this.#admission.withActivity(() => this.#files.triggerTransaction(async (triggers, save) => {
        for (const [id, { item, result }] of this.#unpublished) {
          if (this.#active.has(id)) continue;
          try { await this.#finish(item, triggers.find(row => row.id === id), result, save); this.#unpublished.delete(id); }
          catch { /* Retain the confirmed outcome until its private store can accept it. */ }
        }
        const paths = (await this.#files.files(join(this.#files.triggerRoot, 'inbox'))).sort();
        for (const path of paths) {
          this.#abort.signal.throwIfAborted();
          let item: Delivery | null;
          try { item = readDelivery(await this.#files.readObject(path, 512_000), path); }
          catch (error) {
            if (error instanceof GatewayReadError && error.status === 403) continue;
            if (!(error instanceof SyntaxError || error instanceof TypeError || error instanceof GatewayReadError && error.status === 413)) throw error;
            item = null;
          }
          if (!item) {
            await this.#files.write(join(this.#files.triggerRoot, 'failed', basename(path)), { status: 'error', error: 'Invalid queued trigger delivery.' });
            await this.#files.remove(path);
            continue;
          }
          if (this.pending(item.trigger_id)) continue;
          const trigger = triggers.find(row => row.id === item.trigger_id);
          const record = await this.#files.readObject(auditPath(this.#files, item), 512_000);
          if (!record || record.run_id !== item.id || record.session_key !== item.session_key ||
              record.created_at_ms !== item.created_at_ms || record.trigger_id !== item.trigger_id) {
            await this.#finish(item, trigger, { status: 'error', error: 'Queued trigger audit could not be verified.' }, save);
          } else if (record.status === 'ok' || record.status === 'error') {
            await this.#finish(item, trigger, { status: record.status,
              ...(typeof record.response === 'string' ? { response: record.response } : {}),
              ...(typeof record.error === 'string' ? { error: record.error } : {}) }, save);
          } else if (record.status === 'processing') {
            await this.#finish(item, trigger, { status: 'error', error: 'Local trigger interrupted before its outcome could be confirmed.' }, save);
          } else if (record.status !== 'queued' || !matches(trigger, item)) {
            await this.#finish(item, trigger, { status: 'error', error: 'Bound trigger is disabled or unavailable.' }, save);
          } else this.#begin(item, trigger);
        }
      }));
    } catch { if (!this.#abort.signal.aborted) console.warn('Could not advance the private local trigger queue.'); }
    finally { this.wake(500); }
  }

  #begin(item: Delivery, trigger: AutomationTrigger): void {
    const release = this.#admission.activity(), controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.#abort.signal]);
    const task = this.#execute(item, trigger, signal)
      .catch(() => console.warn('Could not record the private trigger result.'))
      .finally(() => { this.#active.delete(item.trigger_id); release(); this.wake(); });
    this.#active.set(item.trigger_id, { controller, task });
  }

  async #execute(item: Delivery, trigger: AutomationTrigger, signal: AbortSignal): Promise<void> {
    let started = false, result: Terminal;
    try {
      if (await this.#generation(item.session_key) !== item.session_generation) throw new GatewayReadError(404, 'Bound session is unavailable.');
      const response = await this.#slots.submit(this.#submit, {
        key: item.session_key, generation: item.session_generation, id: 'trigger:' + item.id, kind: 'local_trigger', label: trigger.name,
        prompt: item.content, history: 'Local trigger received: ' + trigger.name + '\n\n' + item.content,
        beforeSubmit: readySignal => this.#files.triggerTransaction(async rows => {
          readySignal.throwIfAborted();
          if (!matches(rows.find(row => row.id === item.trigger_id), item)) throw new GatewayReadError(404, 'Bound trigger is unavailable.');
          // Crossing this private receipt means the same input will never be submitted again.
          await this.#files.write(auditPath(this.#files, item), { ...makeAudit(item, trigger), status: 'processing' });
          started = true;
        }),
      }, signal);
      if (!started) throw new Error('Local trigger turn did not publish admission');
      result = { status: 'ok', response: auditText(response) };
    } catch (error) {
      if (this.#abort.signal.aborted && !started) return;
      result = { status: 'error', error: signal.aborted || error instanceof Error && error.name === 'AbortError' ? 'Local trigger cancelled.' :
        error instanceof GatewayReadError && error.status === 404 ? 'Bound session or trigger is unavailable.' : error instanceof AutomationTurnFailure ? error.message : 'Local trigger turn failed.' };
    }
    try { await this.#files.triggerTransaction((rows, save) => this.#finish(item, rows.find(row => row.id === item.trigger_id), result, save)); }
    catch (error) { this.#unpublished.set(item.trigger_id, { item, result }); throw error; }
  }

  async #finish(item: Delivery, trigger: AutomationTrigger | undefined, terminal: Terminal, save: () => Promise<void>): Promise<void> {
    await this.#files.write(auditPath(this.#files, item), { ...makeAudit(item, trigger), ...terminal });
    if (trigger?.session_key === item.session_key && !trigger.run_history.some(run => run.run_id === item.id)) {
      trigger.last_run_at_ms = item.created_at_ms;
      trigger.last_status = terminal.status;
      trigger.last_error = terminal.error ?? null;
      trigger.updated_at_ms = Math.max(trigger.updated_at_ms, Date.now());
      trigger.run_history = [...trigger.run_history, { run_at_ms: item.created_at_ms, status: terminal.status,
        error: terminal.error ?? null, duration_ms: 0, run_id: item.id, session_key: item.session_key }].slice(-20);
      await save();
    }
    await this.#files.remove(inboxPath(this.#files, item));
  }

  async close(): Promise<void> {
    this.#abort.abort(new AgentLoopCancellation('Gateway shutdown', false));
    clearTimeout(this.#timer);
    await this.#pumping;
    await Promise.allSettled([...this.#active.values()].map(item => item.task));
  }
}
