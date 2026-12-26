import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, opendir, realpath, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { fsyncDirectory } from '../session/files.ts';
import { object } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { GatewayReadError } from './reads.ts';
export const images = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
export const videos = ['video/mp4', 'video/webm', 'video/quicktime'];
export const documents = ['application/json', 'application/pdf', 'application/toml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/x-yaml', 'application/xhtml+xml', 'application/xml', 'application/yaml', 'text/csv', 'text/html', 'text/markdown', 'text/plain', 'text/xml', 'text/yaml'];
const allowed = new Set([...images, ...videos, ...documents]);
export type GatewayMessageAttachment = Readonly<({ reference: string; path?: never } | { path: string; reference?: never }) & { name?: string }>;
export function parseGatewayMessageAttachments(raw: unknown): GatewayMessageAttachment[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 5) throw new GatewayReadError(400, 'invalid message attachments');
  return raw.map(item => {
    if (!object(item) || Object.keys(item).some(key => !['reference', 'path', 'name'].includes(key)) || (item.path === undefined) === (item.reference === undefined)) throw new GatewayReadError(400, 'invalid attachment reference');
    const name = typeof item.name === 'string' ? stripPythonWhitespace(item.name.replace(/[<>:"/\\|?*]/g, '_')) : '';
    if (item.path !== undefined) { if (typeof item.path !== 'string' || !item.path || [...item.path].length > 4096) throw new GatewayReadError(400, 'invalid local attachment path'); return { path: item.path, ...(name ? { name } : {}) }; }
    if (typeof item.reference !== 'string' || !/^attachment_[a-f0-9]{48}$/.test(item.reference)) throw new GatewayReadError(400, 'invalid attachment reference');
    return { reference: item.reference, ...(name ? { name } : {}) };
  });
}
export type StagedAttachment = Readonly<{ path: string; mime: string; size: number; name: string }>;
type Entry = StagedAttachment & { owner: object; expires: number };
type Reservation = { owner: object; mime: string; size: number; request: IncomingMessage; task: Promise<string> };
/** Connection-owned, bounded binary staging; paths never appear in HTTP responses. */
export class GatewayAttachments {
  readonly #root: string; readonly #deleting = new Map<string, Entry>(); readonly #tokens = new Map<string, object>(); readonly #entries = new Map<string, Entry>(); readonly #active = new Set<Reservation>();
  readonly #ttl: number; readonly #now: () => number; readonly #idle: number; readonly #total: number;
  readonly #cleanup = new Set<Promise<unknown>>(); readonly #claiming = new Set<string>(); readonly #claims = new Map<Promise<unknown>, object>(); #closed = false;
  private constructor(root: string, options: { ttlSeconds?: number; now?: () => number; idleTimeoutMs?: number; totalTimeoutMs?: number }) {
    this.#root = root; this.#ttl = options.ttlSeconds ?? 600; this.#now = options.now ?? (() => performance.now() / 1000); this.#idle = options.idleTimeoutMs ?? 30000; this.#total = options.totalTimeoutMs ?? 300000;
    if (![this.#ttl, this.#idle, this.#total].every(value => Number.isFinite(value) && value > 0)) throw new RangeError('attachment deadlines must be positive');
  }
  static async create(root: string, options: { ttlSeconds?: number; now?: () => number; idleTimeoutMs?: number; totalTimeoutMs?: number } = {}): Promise<GatewayAttachments> {
    await mkdir(root, { recursive: true, mode: 0o700 }); const canonical = await realpath(root), journal = join(canonical, '.pending-attachments'); await mkdir(journal, { recursive: true, mode: 0o700 });
    let scanned = 0; for await (const marker of await opendir(journal)) { if (++scanned > 4096) throw new Error('attachment staging journal exceeds capacity'); if (!/^[a-f0-9-]{36}\.upload$/.test(marker.name) || !marker.isFile()) continue; await unlink(join(canonical, marker.name)).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); await unlink(join(journal, marker.name)); }
    return new GatewayAttachments(canonical, options);
  }
  issue(owner: object): { path: string; token: string } {
    if (this.#closed || this.#tokens.size >= 1024) throw new GatewayReadError(503, 'upload capability unavailable');
    const token = randomBytes(32).toString('base64url'); this.#tokens.set(token, owner); return { path: '/api/attachments', token };
  }
  #owner(token: string): object { const owner = this.#tokens.get(token); if (!owner || this.#closed) throw new GatewayReadError(401, 'unauthorized'); return owner; }
  authorizeUpload(token: string): void { this.#owner(token); }
  inspectUpload(token: string, references: readonly string[]): readonly StagedAttachment[] { return this.inspect(this.#owner(token), references); }
  #track(task: Promise<unknown>): void { this.#cleanup.add(task); void task.finally(() => this.#cleanup.delete(task)).catch(() => {}); }
  #remove(reference: string): void {
    const entry = this.#entries.get(reference); if (!entry) return; this.#entries.delete(reference); this.#deleting.set(reference, entry);
    this.#track((async () => { await this.#unlink(entry.path); this.#deleting.delete(reference); })());
  }
  async #unlink(path: string): Promise<void> { for (const target of [path, join(this.#root, '.pending-attachments', basename(path))]) await unlink(target).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
  #prune(): void { for (const [reference, entry] of this.#entries) if (this.#now() > entry.expires && !this.#claiming.has(reference)) this.#remove(reference); }
  async revoke(owner: object): Promise<void> {
    for (const [token, actual] of this.#tokens) if (actual === owner) this.#tokens.delete(token);
    const tasks = [...this.#active].filter(item => item.owner === owner); for (const item of tasks) item.request.destroy(new Error('upload connection closed'));
    await Promise.allSettled([...this.#claims].filter(([, actual]) => actual === owner).map(([task]) => task));
    for (const [reference, entry] of this.#entries) if (entry.owner === owner) this.#remove(reference);
    await Promise.allSettled(tasks.map(item => item.task)); await Promise.allSettled([...this.#cleanup]);
  }
  upload(token: string, request: IncomingMessage, mime: string, size: number, name: string, begin: () => void): Promise<string> {
    const owner = this.#owner(token); this.#prune();
    if (!allowed.has(mime)) throw new GatewayReadError(400, 'Unsupported attachment MIME');
    const video = videos.includes(mime), limit = video ? 20 * 1024 * 1024 : 6 * 1024 * 1024;
    if (!Number.isSafeInteger(size) || size <= 0 || size > limit) throw new GatewayReadError(400, 'Invalid attachment size');
    const entries = [...this.#entries.values(), ...this.#deleting.values()], active = [...this.#active], owned = [...entries, ...active].filter(item => item.owner === owner);
    if (entries.length + active.length >= 128 || [...entries, ...active].reduce((total, item) => total + item.size, size) > 128 * 1024 * 1024) throw new GatewayReadError(429, 'attachment staging capacity exceeded');
    if (owned.filter(item => videos.includes(item.mime)).length + Number(video) > 1 || owned.filter(item => !videos.includes(item.mime)).length + Number(!video) > 4 || owned.filter(item => !videos.includes(item.mime)).reduce((total, item) => total + item.size, video ? 0 : size) > 24 * 1024 * 1024) throw new GatewayReadError(400, 'Too many attachments');
    const path = join(this.#root, `${randomUUID()}.upload`), reference = `attachment_${randomBytes(24).toString('hex')}`;
    const task = this.#receive(owner, token, request, { path, mime, size, name: [...basename(name.replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '')].slice(0, 160).join('') || 'attachment' }, reference, begin);
    const reservation: Reservation = { owner, mime, size, request, task }; this.#active.add(reservation); void task.finally(() => this.#active.delete(reservation)).catch(() => {}); return task;
  }
  async #receive(owner: object, token: string, request: IncomingMessage, entry: StagedAttachment, reference: string, begin: () => void): Promise<string> {
    let committed = false;
    const silence = () => {}; request.on('error', silence); request.once('close', () => request.off('error', silence));
    const timeout = setTimeout(() => request.destroy(new Error('attachment upload timed out')), this.#total); timeout.unref(); request.setTimeout(this.#idle, () => request.destroy(new Error('attachment upload stalled')));
    try {
      const marker = await open(join(this.#root, '.pending-attachments', basename(entry.path)), 'wx', 0o600); try { await marker.sync(); } finally { await marker.close(); } await fsyncDirectory(join(this.#root, '.pending-attachments'));
      const file = await open(entry.path, 'wx', 0o600);
      try {
        if (this.#tokens.get(token) !== owner || request.destroyed) throw new GatewayReadError(400, 'Connection closed during upload'); begin();
        let received = 0;
        for await (const chunk of request) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); received += bytes.length;
          if (received > entry.size) throw new GatewayReadError(400, 'Attachment size does not match Content-Length');
          await file.writeFile(bytes);
        }
        if (received !== entry.size || this.#tokens.get(token) !== owner) throw new GatewayReadError(400, 'Connection closed during upload');
        await file.sync();
      } finally { await file.close(); }
      this.#entries.set(reference, { ...entry, owner, expires: this.#now() + this.#ttl }); committed = true; return reference;
    } finally { clearTimeout(timeout); request.setTimeout(0); if (!committed) await this.#unlink(entry.path).catch(error => { this.#deleting.set(reference, { ...entry, owner, expires: 0 }); throw error; }); }
  }
  claimUpload<T>(token: string, references: readonly string[], accept: (entries: readonly StagedAttachment[]) => Promise<T>): Promise<T> { return this.claim(this.#owner(token), references, accept); }
  claim<T>(owner: object, references: readonly string[], accept: (entries: readonly StagedAttachment[]) => Promise<T>): Promise<T> {
    if (![...this.#tokens.values()].includes(owner) || references.some(reference => this.#claiming.has(reference))) throw new GatewayReadError(400, 'Invalid attachment reference');
    const entries = this.inspect(owner, references); for (const reference of references) this.#claiming.add(reference);
    const task = Promise.resolve().then(() => accept(entries)).then(result => { for (const reference of references) { this.#claiming.delete(reference); this.#remove(reference); } return result; }).finally(() => { for (const reference of references) this.#claiming.delete(reference); this.#claims.delete(task); });
    this.#claims.set(task, owner); return task;
  }
  inspect(owner: object, references: readonly string[]): readonly StagedAttachment[] {
    this.#prune(); if (new Set(references).size !== references.length) throw new GatewayReadError(400, 'Duplicate attachment reference');
    return references.map(reference => { const entry = this.#entries.get(reference); if (!entry || entry.owner !== owner) throw new GatewayReadError(400, 'Invalid attachment reference'); const { path, mime, size, name } = entry; return { path, mime, size, name }; });
  }
  async close(): Promise<void> { this.#closed = true; for (const owner of new Set(this.#tokens.values())) await this.revoke(owner); await Promise.allSettled([...this.#active].map(item => item.task)); await Promise.allSettled([...this.#cleanup]); if (this.#deleting.size) throw new Error('attachment staging cleanup failed'); }
}
