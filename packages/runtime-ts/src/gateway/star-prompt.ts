import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { atomicPrivateWrite, withNamespaceLock } from '../session/files.ts';
import { GatewayReadError } from './reads.ts';
type State = { completed_replies: number; active_days: string[]; recent_turns: string[]; shown_count: number; next_prompt_at: number; dismissed_forever: boolean };
const empty = (): State => ({ completed_replies: 0, active_days: [], recent_turns: [], shown_count: 0, next_prompt_at: 0, dismissed_forever: false });
/** Persist display grants before replying; malformed state never resets a dismissal. */
export class GatewayStarPrompt {
  readonly #path: string; readonly #now: () => number; #tail: Promise<unknown> = Promise.resolve(); #closed = false;
  constructor(path: string, options: { now?: () => number } = {}) { this.#path = path; this.#now = options.now ?? (() => Date.now() / 1000); }
  async #read(): Promise<State> {
    let file; try { file = await open(this.#path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty(); throw error; }
    try {
      const data = Buffer.alloc(16385); let size = 0; while (size < data.length) { const part = await file.read(data, size, data.length - size, size); if (!part.bytesRead) break; size += part.bytesRead; }
      if (size > 16384) throw new GatewayReadError(500, 'invalid saved reminder preference');
      const raw: unknown = JSON.parse(data.subarray(0, size).toString()); if (!object(raw)) throw new GatewayReadError(500, 'invalid saved reminder preference'); const value = { ...empty(), ...raw };
      const count = (item: unknown, maximum: number) => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0 && item <= maximum;
      const strings = (items: unknown, maximum: number): items is string[] => Array.isArray(items) && items.length <= maximum && items.every(item => typeof item === 'string');
      if (!count(value.completed_replies, 10) || !count(value.shown_count, 2) || !strings(value.active_days, 3) || !strings(value.recent_turns, 10) || typeof value.next_prompt_at !== 'number' || !Number.isFinite(value.next_prompt_at) || value.next_prompt_at < 0 || typeof value.dismissed_forever !== 'boolean') throw new GatewayReadError(500, 'invalid saved reminder preference');
      return { completed_replies: value.completed_replies as number, active_days: value.active_days, recent_turns: value.recent_turns, shown_count: value.shown_count as number, next_prompt_at: value.next_prompt_at, dismissed_forever: value.dismissed_forever };
    } finally { await file.close(); }
  }
  #update(action: 'completed' | 'claim' | 'dismiss', turn = ''): Promise<boolean> {
    if (this.#closed) return Promise.reject(new GatewayReadError(503, 'reminder owner is closing'));
    const task = this.#tail.catch(() => {}).then(async () => {
      await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
      return withNamespaceLock(this.#path + '.lock', async () => {
        const state = await this.#read(); if (state.dismissed_forever || state.shown_count >= 2 && action !== 'dismiss') return false;
        const now = this.#now(); if (!Number.isFinite(now) || now < 0) throw new Error('invalid reminder clock'); let show = false;
        if (action === 'dismiss') state.dismissed_forever = true;
        else if (action === 'completed') {
          if (!turn || state.recent_turns.includes(turn) || state.completed_replies >= 10 && state.active_days.length >= 3) return false;
          const day = new Date(now * 1000).toISOString().slice(0, 10); state.completed_replies = Math.min(10, state.completed_replies + 1); if (!state.active_days.includes(day) && state.active_days.length < 3) state.active_days.push(day); state.recent_turns = [...state.recent_turns.slice(-9), turn];
        } else { if (state.completed_replies < 10 || state.active_days.length < 3 || now < state.next_prompt_at) return false; state.shown_count++; state.next_prompt_at = now + 30 * 24 * 60 * 60; show = true; }
        await atomicPrivateWrite(this.#path, JSON.stringify(state, null, 2)); return show;
      }, { timeoutMs: 2000 });
    }); this.#tail = task; return task;
  }
  completed(turn: string): Promise<boolean> { if (!/^[A-Za-z0-9._:-]{1,128}$/.test(turn)) return Promise.resolve(false); return this.#update('completed', turn); }
  async mutate(action: 'claim' | 'dismiss', payload: ConfigObject): Promise<ConfigObject> { if (Object.keys(payload).length) throw new GatewayReadError(400, 'reminder mutation does not accept parameters'); return { show: await this.#update(action) }; }
  async close(): Promise<void> { this.#closed = true; await Promise.allSettled([this.#tail]); }
}
