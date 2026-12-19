import type { GatewayConfiguration } from './configuration.ts';
import { GatewayRaster, rasterStoredBytes } from './raster.ts';
import type { SanitizedRaster } from './raster.ts';
import { readInstanceBytes } from './settings-local-json.ts';
import { GatewayReadError } from './reads.ts';
/** Instance background bytes; all reads are revalidated without changing the stored file. */
export class GatewayBackground {
  readonly #configuration: GatewayConfiguration; readonly #raster: GatewayRaster; readonly #pending = new Set<Promise<unknown>>(); #tail: Promise<unknown> = Promise.resolve(); #closed = false;
  constructor(configuration: GatewayConfiguration, options: { temporaryRoot?: string } = {}) { this.#configuration = configuration; this.#raster = new GatewayRaster(options); }
  get activeProcessId(): number | null { return this.#raster.activeProcessId; }
  get pendingCount(): number { return this.#pending.size; }
  #serial<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.#closed || this.#pending.size >= 16) return Promise.reject(new GatewayReadError(503, 'background owner unavailable'));
    const task = this.#tail.catch(() => {}).then(async () => { if (this.#closed) throw new GatewayReadError(503, 'background owner closed'); signal?.throwIfAborted(); return operation(); }); this.#tail = task; this.#pending.add(task); void task.finally(() => this.#pending.delete(task)).catch(() => {}); return task;
  }
  read(signal?: AbortSignal): Promise<SanitizedRaster> {
    return this.#serial(async () => { const config = await this.#configuration.run(config => config), bytes = await readInstanceBytes(config, ['webui', 'background.png'], rasterStoredBytes); if (bytes === undefined) throw new GatewayReadError(404, 'Background not found'); return this.#raster.storedPNG(bytes, signal); }, signal);
  }
  async close(): Promise<void> { this.#closed = true; try { await this.#raster.close(); } finally { await Promise.allSettled([...this.#pending]); } }
}
