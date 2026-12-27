import { automationJson, parseAutomationJson } from './automation-json.ts';
import { constants } from 'node:fs';
import { mkdir, open, readdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicPrivateWrite, fsyncDirectory, withNamespaceLock } from '../session/files.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
import { decodeAutomationJob, decodeAutomationTrigger, normalizeAutomationJob, encodeAutomationJob, encodeAutomationTrigger } from './automation-models.ts';
import type { AutomationJob, AutomationTrigger } from './automation-models.ts';
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
/** One isolated instance owns its metadata files. It never starts a scheduler or recovers damaged stores. */
export class AutomationStorage {
  readonly cronRoot: string; readonly triggerRoot: string; readonly #now: () => number; readonly #authorize: (path: string) => Promise<void>; readonly #triggerMetadata: boolean; #tail: Promise<unknown> = Promise.resolve();
  constructor(configRoot: string, workspaceRoot: string, authorize: (path: string) => Promise<void>, now: () => number = Date.now, privateTriggers = false, triggerMetadata = true) { this.#triggerMetadata = triggerMetadata; this.#now = now; this.cronRoot = join(configRoot, 'cron'); this.triggerRoot = privateTriggers ? join(configRoot, 'local-triggers') : join(workspaceRoot, 'triggers'); this.#authorize = authorize; }
  async readText(path: string, maximum = 8 * 1024 * 1024): Promise<string | null> {
    await this.#authorize(path); let file; try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) { if (missing(error)) return null; throw error; }
    try { const info = await file.stat(); if (!info.isFile() || info.nlink !== 1) throw new GatewayReadError(403, 'automation state has shared or unsupported identity'); if (info.size > maximum) throw new GatewayReadError(413, 'automation state exceeds supported limit'); const bytes = Buffer.alloc(info.size + 1); let bytesRead = 0; while (bytesRead < bytes.length) { const result = await file.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead); if (!result.bytesRead) break; bytesRead += result.bytesRead; } if (bytesRead === bytes.length) throw new GatewayReadError(409, 'automation state changed during the read'); return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, bytesRead)); } finally { await file.close(); }
  }
  async readObject(path: string, maximum?: number): Promise<ConfigObject | null> { const text = await this.readText(path, maximum); if (text === null) return null; const value: unknown = parseAutomationJson(text); if (!object(value)) throw new Error('automation state must be an object'); return value; }
  async files(root: string): Promise<string[]> { await this.#authorize(join(root, '.identity')); let names: string[]; try { names = await readdir(root); } catch (error) { if (missing(error)) return []; throw error; } if (names.length > 10000) throw new GatewayReadError(413, 'automation directory exceeds supported scan limit'); return names.filter(name => name.endsWith('.json')).map(name => join(root, name)); }
  async write(path: string, value: ConfigObject, maximum = 8 * 1024 * 1024): Promise<void> { const content = automationJson(value) + '\n'; if (Buffer.byteLength(content) > maximum) throw new GatewayReadError(413, 'automation state exceeds supported limit'); await this.#authorize(path); await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await this.#authorize(path); await atomicPrivateWrite(path, content); }
  async remove(path: string): Promise<void> { await this.#authorize(path); try { await unlink(path); await fsyncDirectory(dirname(path)); } catch (error) { if (!missing(error)) throw error; } }
  async #jobs(): Promise<AutomationJob[]> {
    try {
      const store = await this.readObject(join(this.cronRoot, 'jobs.json')); if (store && !Array.isArray(store.jobs)) throw new Error('invalid automation store'); const jobs = new Map((store?.jobs as ConfigObject[] ?? []).map(raw => { const job = decodeAutomationJob(raw); return [job.id, job] as const; }));
      const actions = await this.readText(join(this.cronRoot, 'action.jsonl')); for (const line of actions?.split('\n') ?? []) { if (!line.trim()) continue; try { const action: unknown = parseAutomationJson(line); if (!object(action) || typeof action.action !== 'string' || !object(action.params)) continue; if (action.action === 'del') { if (typeof action.params.job_id === 'string') jobs.delete(action.params.job_id); } else { const job = decodeAutomationJob(action.params), prior = jobs.get(job.id); if (!prior || Number(job.payload.binding_version) >= Number(prior.payload.binding_version)) jobs.set(job.id, job); } } catch { /* The source action journal skips malformed individual records without recovering the store. */ } }
      for (const job of jobs.values()) normalizeAutomationJob(job, this.#now()); return [...jobs.values()];
    } catch (error) { if (error instanceof GatewayReadError) throw error; throw new GatewayReadError(500, 'automation store could not be loaded; the original file was left unchanged'); }
  }
  async #triggers(): Promise<AutomationTrigger[]> { try { const store = await this.readObject(join(this.triggerRoot, 'triggers.json')); if (!store) return []; if (!Array.isArray(store.triggers)) throw new Error('invalid local trigger store'); return store.triggers.filter(object).map(decodeAutomationTrigger); } catch (error) { if (error instanceof GatewayReadError) throw error; throw new GatewayReadError(500, 'trigger store could not be loaded; the original file was left unchanged'); } }
  async #withLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
    await this.#authorize(path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await this.#authorize(path);
    return withNamespaceLock(path, operation);
  }
  triggerTransaction<T>(operation: (triggers: AutomationTrigger[], save: () => Promise<void>) => Promise<T>): Promise<T> {
    return this.#withLock(join(this.triggerRoot, '.lock'), async () => {
      const triggers = await this.#triggers();
      return operation(triggers, () => this.write(join(this.triggerRoot, 'triggers.json'), { version: 1, triggers: triggers.map(encodeAutomationTrigger) }));
    });
  }
  cronTransaction<T>(operation: (jobs: AutomationJob[], save: () => Promise<void>) => Promise<T>): Promise<T> {
    const task = this.#tail.catch(() => {}).then(() => this.#withLock(this.cronRoot + '.lock', async () => {
      const jobs = await this.#jobs();
      return operation(jobs, async () => {
        await this.write(join(this.cronRoot, 'jobs.json'), { version: 1, jobs: jobs.map(encodeAutomationJob) });
        const path = join(this.cronRoot, 'action.jsonl');
        if (await this.readText(path) !== null) { await this.#authorize(path); await atomicPrivateWrite(path, ''); }
      });
    }));
    this.#tail = task;
    return task;
  }
  /** Cross-process lock names match the Python metadata owners. */
  transaction<T>(operation: (jobs: AutomationJob[], triggers: AutomationTrigger[], save: (kind: 'cron' | 'trigger') => Promise<void>) => Promise<T>): Promise<T> {
    return this.cronTransaction((jobs, saveCron) => this.#triggerMetadata
      ? this.triggerTransaction((triggers, saveTrigger) => operation(jobs, triggers, kind => kind === 'trigger' ? saveTrigger() : saveCron()))
      : operation(jobs, [], kind => {
        if (kind === 'trigger') throw new GatewayReadError(403, 'Local trigger storage is outside the approved scope.');
        return saveCron();
      }));
  }
  async deleteTriggerDeliveries(id: string): Promise<void> { for (const directory of ['inbox', 'processing', 'failed']) for (const path of await this.files(join(this.triggerRoot, directory))) { let record: ConfigObject | null; try { record = await this.readObject(path, 2 * 1024 * 1024); } catch (error) { if (error instanceof GatewayReadError && error.status === 403) throw error; continue; } const delivery = object(record?.delivery) ? record.delivery : record; if (delivery && (delivery.triggerId ?? delivery.trigger_id) === id) { await this.#authorize(path); await unlink(path); } } }
  async close(): Promise<void> { await Promise.allSettled([this.#tail]); }
}
