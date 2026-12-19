import { constants } from 'node:fs';
import { mkdtemp, writeFile, open, rm } from 'node:fs/promises';
import { join, dirname, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { object } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
export const rasterUploadBytes = 6 * 1024 * 1024, rasterStoredBytes = 128 * 1024 * 1024, rasterMaxPixels = 32_000_000;
export type SanitizedRaster = Readonly<{ data: Buffer; width: number; height: number; channels: number }>;
type Job = { controller: AbortController; task: Promise<SanitizedRaster> };
/** One owned subprocess at a time; cancellation/close kills and drains before private-file removal. */
export class GatewayRaster {
  readonly #jobs = new Set<Job>(); readonly #leftovers = new Set<string>(); readonly #temporaryRoot: string; readonly #timeout: number; #closed = false; #pid: number | null = null;
  constructor(options: { temporaryRoot?: string; timeoutMs?: number } = {}) { this.#temporaryRoot = options.temporaryRoot ?? tmpdir(); this.#timeout = options.timeoutMs ?? 12000; if (!isAbsolute(this.#temporaryRoot) || !Number.isFinite(this.#timeout) || this.#timeout <= 0 || this.#timeout > 12000) throw new RangeError('invalid raster owner budget'); }
  get activeProcessId(): number | null { return this.#pid; }
  upload(bytes: Buffer, mime: string, signal?: AbortSignal): Promise<SanitizedRaster> { return this.#start(bytes, mime, 'upload', signal); }
  storedPNG(bytes: Buffer, signal?: AbortSignal): Promise<SanitizedRaster> { return this.#start(bytes, 'image/png', 'stored', signal); }
  #start(bytes: Buffer, mime: string, kind: 'upload' | 'stored', signal?: AbortSignal): Promise<SanitizedRaster> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.#closed || this.#jobs.size) return Promise.reject(new GatewayReadError(503, 'raster decoder unavailable'));
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime) || !bytes.length || bytes.length > (kind === 'upload' ? rasterUploadBytes : rasterStoredBytes)) return Promise.reject(new GatewayReadError(400, 'Invalid background image'));
    const controller = new AbortController(), abort = () => controller.abort(signal!.reason); signal?.addEventListener('abort', abort, { once: true });
    const snapshot = Buffer.from(bytes), job: Job = { controller, task: Promise.resolve().then(() => this.#run(snapshot, mime, kind, controller.signal)) }; this.#jobs.add(job);
    return job.task.finally(() => { this.#jobs.delete(job); signal?.removeEventListener('abort', abort); });
  }
  async #run(bytes: Buffer, mime: string, kind: string, signal: AbortSignal): Promise<SanitizedRaster> {
    let directory: string | undefined;
    try {
      signal.throwIfAborted(); directory = await mkdtemp(join(this.#temporaryRoot, 'nanobot-raster-')); signal.throwIfAborted(); await writeFile(join(directory, 'input'), bytes, { mode: 0o600 }); signal.throwIfAborted();
      const child = spawn(process.execPath, [fileURLToPath(new URL('./raster-worker.ts', import.meta.url)), directory, mime, kind], { cwd: directory, env: { PATH: dirname(process.execPath), LANG: 'C.UTF-8', TMPDIR: directory, TEMP: directory, TMP: directory, SHARP_IGNORE_GLOBAL_LIBVIPS: '1', VIPS_DISC_THRESHOLD: String(rasterStoredBytes * 2) }, stdio: ['ignore', 'pipe', 'pipe'] });
      this.#pid = child.pid ?? null; let output = '', errors = '', errorBytes = 0, overflow = false, timedOut = false; const stop = () => { child.kill('SIGKILL'); }, abort = () => stop();
      const exited = once(child, 'close'); child.stdout.on('data', bytes => { if (Buffer.byteLength(output) + bytes.length > 4096) { overflow = true; stop(); } else output += bytes.toString(); }); child.stderr.on('data', bytes => { errorBytes += bytes.length; if (errorBytes <= 8192) errors += bytes.toString(); if (errorBytes > 8192) { overflow = true; stop(); } });
      signal.addEventListener('abort', abort, { once: true }); const deadline = setTimeout(() => { timedOut = true; stop(); }, this.#timeout);
      let status: unknown; try { if (signal.aborted) stop(); [status] = await exited; } finally { clearTimeout(deadline); signal.removeEventListener('abort', abort); this.#pid = null; }
      signal.throwIfAborted(); if (status !== 0 || overflow || timedOut) throw timedOut || !overflow && errors.trim() === 'Invalid raster image' ? new GatewayReadError(400, 'Invalid background image') : new GatewayReadError(503, 'raster decoder unavailable');
      let metadata: unknown; try { metadata = JSON.parse(output); } catch { throw new GatewayReadError(400, 'Invalid background image'); }
      if (!object(metadata) || typeof metadata.width !== 'number' || typeof metadata.height !== 'number' || !Number.isSafeInteger(metadata.width) || !Number.isSafeInteger(metadata.height) || metadata.width <= 0 || metadata.height <= 0 || metadata.width * metadata.height > rasterMaxPixels || typeof metadata.channels !== 'number' || ![3, 4].includes(metadata.channels) || typeof metadata.bytes !== 'number' || !Number.isSafeInteger(metadata.bytes) || metadata.bytes < 1 || metadata.bytes > rasterStoredBytes) throw new GatewayReadError(400, 'Invalid background image');
      const file = await open(join(directory, 'output.png'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try { const info = await file.stat(); if (!info.isFile() || info.size !== metadata.bytes) throw new GatewayReadError(400, 'Invalid background image'); const data = Buffer.alloc(metadata.bytes); let read = 0; while (read < data.length) { const result = await file.read(data, read, data.length - read, read); if (!result.bytesRead) break; read += result.bytesRead; } if (read !== data.length) throw new GatewayReadError(400, 'Invalid background image'); signal.throwIfAborted(); return Object.freeze({ data, width: metadata.width, height: metadata.height, channels: metadata.channels }); } finally { await file.close(); }
    } finally { if (directory) { try { await rm(directory, { recursive: true, force: true }); this.#leftovers.delete(directory); } catch (error) { this.#leftovers.add(directory); throw error; } } }
  }
  async close(): Promise<void> { this.#closed = true; for (const job of this.#jobs) job.controller.abort(new GatewayReadError(503, 'raster decoder closed')); await Promise.allSettled([...this.#jobs].map(job => job.task)); for (const directory of this.#leftovers) { try { await rm(directory, { recursive: true, force: true }); this.#leftovers.delete(directory); } catch { /* Retain and report failed private-file cleanup. */ } } if (this.#leftovers.size) throw new Error('raster temporary cleanup failed'); }
}
