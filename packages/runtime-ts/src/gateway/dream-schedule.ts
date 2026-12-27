import { RuntimeMaintenanceError } from '../bus/admission.ts';
import type { RuntimeAdmission } from '../bus/admission.ts';
import type { Dream } from '../agent/dream.ts';
import { openDreamFile } from '../agent/dream-files.ts';
import { object } from '../config/decoder.ts';
import { atomicPrivateWrite } from '../session/files.ts';
import { nextAutomationRun } from './automation-schedule.ts';
import type { AutomationSchedule } from './automation-schedule.ts';

type DreamSchedule = Readonly<{ enabled: boolean; intervalH: number; cron?: string | null }>;
type ScheduleOptions = { path: string; authorize: (path: string) => Promise<void>; timezone: string; config: DreamSchedule; owner: Dream; admission: RuntimeAdmission };
function rule(config: DreamSchedule, zone: string): AutomationSchedule {
  if (config.cron) return { kind: 'cron', at_ms: null, every_ms: null, expr: config.cron, tz: zone };
  const interval = config.intervalH * 3_600_000;
  if (!Number.isSafeInteger(interval) || interval <= 0) throw new Error('Invalid Dream interval');
  return { kind: 'every', at_ms: null, every_ms: interval, expr: null, tz: null };
}

/** Runs the single internal Dream trigger. This never opens the user cron store. */
export class GatewayDreamSchedule {
  readonly #options: ScheduleOptions;
  readonly #rule: AutomationSchedule;
  readonly #identity: string;
  readonly #abort = new AbortController();
  #due: number | null = null;
  #timer?: ReturnType<typeof setTimeout>;
  #running?: Promise<void>;
  private constructor(options: ScheduleOptions) {
    this.#options = options;
    this.#rule = rule(options.config, options.timezone);
    this.#identity = JSON.stringify(this.#rule);
  }
  static async open(options: ScheduleOptions): Promise<GatewayDreamSchedule> {
    const schedule = new GatewayDreamSchedule(options);
    await options.authorize(options.path);
    const file = await openDreamFile(options.path);
    let raw: unknown = null;
    if (file) try {
      if ((await file.stat()).size > 4096) throw new Error('Invalid Dream schedule state');
      raw = JSON.parse(await file.readFile('utf8'));
    } finally { await file.close(); }
    if (options.config.enabled) {
      schedule.#due = object(raw) && raw.version === 1 && raw.rule === schedule.#identity &&
        typeof raw.due === 'number' && Number.isSafeInteger(raw.due) && raw.due >= 0
        ? raw.due : nextAutomationRun(schedule.#rule, Date.now());
      if (schedule.#due === null || !Number.isSafeInteger(schedule.#due)) throw new Error('Invalid or exhausted Dream schedule');
    }
    await schedule.#save();
    schedule.#arm();
    return schedule;
  }
  async #save(): Promise<void> {
    await this.#options.authorize(this.#options.path);
    await atomicPrivateWrite(this.#options.path, JSON.stringify({ version: 1, rule: this.#identity, due: this.#due }));
  }
  #arm(delay = 0): void {
    if (this.#abort.signal.aborted || this.#due === null) return;
    this.#timer = setTimeout(() => {
      if (this.#due! > Date.now()) { this.#arm(); return; }
      this.#running = this.#tick();
    }, Math.min(Math.max(delay, this.#due - Date.now()), 2_147_483_647));
    this.#timer.unref();
  }
  async #tick(): Promise<void> {
    try {
      const result = await this.#options.admission.withActivity(() => this.#options.owner.run('scheduled', this.#abort.signal));
      if (result.incomplete) console.warn('Scheduled Dream did not finish its history range.');
    } catch (error) {
      if (error instanceof RuntimeMaintenanceError) { this.#arm(1000); return; }
      if (!this.#abort.signal.aborted) console.warn('Scheduled Dream did not complete.');
    }
    if (this.#abort.signal.aborted) return;
    this.#due = nextAutomationRun(this.#rule, Date.now());
    try { await this.#save(); } catch { console.warn('Could not persist the next Dream schedule.'); }
    this.#arm();
  }
  async close(): Promise<void> {
    clearTimeout(this.#timer);
    this.#abort.abort(new Error('Dream schedule is closing'));
    await this.#running;
  }
}
