import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import type { ConfigObject } from '../config/index.ts';
import type { GatewayAttachments, StagedAttachment } from './attachments.ts';
import { saveSettingsBackgroundPNG, deleteSettingsBackgroundPNG } from './settings-background.ts';
import type { GatewayConfiguration } from './configuration.ts';
import { GatewayRaster, rasterStoredBytes, rasterUploadBytes } from './raster.ts';
import type { SanitizedRaster } from './raster.ts';
import { readInstanceBytes } from './settings-local-json.ts';
import { GatewayReadError } from './reads.ts';
/** Instance background bytes; all reads are revalidated without changing the stored file. */
export class GatewayBackground {
  readonly #configuration: GatewayConfiguration; readonly #uploads?: GatewayAttachments; readonly #raster: GatewayRaster; readonly #pending = new Set<Promise<unknown>>(); #tail: Promise<unknown> = Promise.resolve(); #closed = false;
  constructor(configuration: GatewayConfiguration, options: { temporaryRoot?: string; uploads?: GatewayAttachments } = {}) { this.#configuration = configuration; this.#uploads = options.uploads; this.#raster = new GatewayRaster(options); }
  get activeProcessId(): number | null { return this.#raster.activeProcessId; }
  get pendingCount(): number { return this.#pending.size; }
  #serial<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.#closed || this.#pending.size >= 16) return Promise.reject(new GatewayReadError(503, 'background owner unavailable'));
    const task = this.#tail.catch(() => {}).then(async () => { if (this.#closed) throw new GatewayReadError(503, 'background owner closed'); signal?.throwIfAborted(); return operation(); }); this.#tail = task; this.#pending.add(task); void task.finally(() => this.#pending.delete(task)).catch(() => {}); return task;
  }
  read(signal?: AbortSignal): Promise<SanitizedRaster> {
    return this.#serial(async () => { const config = await this.#configuration.run(config => config), bytes = await readInstanceBytes(config, ['webui', 'background.png'], rasterStoredBytes); if (bytes === undefined) throw new GatewayReadError(404, 'Background not found'); return this.#raster.storedPNG(bytes, signal); }, signal);
  }
  update(owner: object, payload: ConfigObject): Promise<ConfigObject> {
    if (Object.keys(payload).some(key => key !== 'reference') || typeof payload.reference !== 'string' || !payload.reference || payload.reference.length > 256) return Promise.reject(new GatewayReadError(400, 'Invalid attachment reference'));
    if (!this.#uploads) return Promise.reject(new GatewayReadError(501, 'background upload owner unavailable'));
    const reference = payload.reference;
    return this.#serial(async () => {
      const outcome = await this.#uploads!.claim(owner, [reference], async entries => {
        try {
          const bytes = await this.#staged(entries[0]), clean = await this.#raster.upload(bytes, entries[0].mime);
          await this.#configuration.run(async config => { if (this.#closed) throw new GatewayReadError(503, 'background owner closed'); await saveSettingsBackgroundPNG(config, clean.data); });
          return { ok: true, value: { ok: true } } as const;
        } catch (error) { return { ok: false, error } as const; }
      });
      if (!outcome.ok) throw outcome.error; return outcome.value;
    });
  }
  delete(payload: ConfigObject): Promise<ConfigObject> {
    if (Object.keys(payload).length) return Promise.reject(new GatewayReadError(400, 'background delete accepts no options'));
    return this.#serial(async () => { await this.#configuration.run(async config => { if (this.#closed) throw new GatewayReadError(503, 'background owner closed'); await deleteSettingsBackgroundPNG(config); }); return { ok: true }; });
  }
  async #staged(entry: StagedAttachment): Promise<Buffer> {
    if (!entry || entry.size < 1 || entry.size > rasterUploadBytes) throw new GatewayReadError(400, 'Unsupported or oversized background');
    const file = await open(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { const info = await file.stat(); if (process.platform !== 'linux' || !info.isFile() || info.size !== entry.size || await realpath(`/proc/self/fd/${file.fd}`) !== entry.path) throw new GatewayReadError(400, 'Invalid staged background'); const bytes = Buffer.alloc(entry.size + 1); let size = 0; while (size < bytes.length) { const read = await file.read(bytes, size, bytes.length - size, size); if (!read.bytesRead) break; size += read.bytesRead; } if (size !== entry.size) throw new GatewayReadError(400, 'Invalid staged background'); return bytes.subarray(0, size); } finally { await file.close(); }
  }
  async close(): Promise<void> { this.#closed = true; try { await this.#raster.close(); } finally { await Promise.allSettled([...this.#pending]); } }
}
