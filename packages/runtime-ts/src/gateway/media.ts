import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, open, opendir, realpath, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { HistoryFact } from '../session/history.ts';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { parseObject } from '../session/records.ts';
import type { SessionRecord } from '../session/records.ts';
import type { SessionState } from '../session/state.ts';
import { atomicPrivateWrite, fsyncDirectory } from '../session/files.ts';
import { workspaceScopeFromMetadata } from '../security/workspace.ts';
import type { WorkspaceDefaults } from '../security/workspace.ts';
import { localAttachmentMime } from './local-attachments.ts';
import type { GatewayLocalAttachments } from './local-attachments.ts';
import { images, videos, documents } from './attachments.ts';
import type { GatewayAttachments, StagedAttachment } from './attachments.ts';
import { GatewayReadError, websocketSessionKey } from './reads.ts';
const imageMimes = new Set(images), allowedMimes = new Set([...images, ...videos, ...documents]);
export function validateGatewayAttachmentBatch(entries: readonly StagedAttachment[]): void {
  const videoCount = entries.filter(item => videos.includes(item.mime)).length;
  if (videoCount > 1 || entries.length - videoCount > 4 || entries.some(item => !allowedMimes.has(item.mime))) throw new GatewayReadError(400, 'invalid attachment batch');
}
type PrivateMedia = { generation: string; authorize: () => void; files: Set<string> };
type MediaEntry = { generation: string; mime: string; size: number; name: string; scope: ConfigObject };
function entry(value: unknown): value is MediaEntry {
  return object(value) && typeof value.generation === 'string' && typeof value.mime === 'string' && allowedMimes.has(value.mime) && typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size > 0 && value.size <= (videos.includes(value.mime) ? 20 : 6) * 1024 * 1024 && typeof value.name === 'string' && value.name.length <= 320 && object(value.scope) && typeof value.scope.project_path === 'string' && ['restricted', 'full'].includes(String(value.scope.access_mode));
}
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const remove = async (path: string) => unlink(path).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
/** Session-owned uploads: generation-bound data URLs and explicitly revoked private files. */
export class GatewayMedia {
  readonly #authorizeRead?: (path: string) => Promise<void>; readonly #localAttachments?: GatewayLocalAttachments; readonly #root: string; readonly #state: SessionState; readonly #defaults: WorkspaceDefaults; readonly #secret = randomBytes(32);
  readonly #private = new Map<string, PrivateMedia>(); #privateReserved = 0;
  readonly #issued = new Map<string, { key: string; expires: number }>(); readonly #now: () => number; readonly #ttl: number; readonly #controllers = new Map<AbortController, string>();
  readonly #tasks = new Map<Promise<unknown>, string | undefined>(); #closed = false;
  #track<T>(task: Promise<T>, key?: string): Promise<T> { this.#tasks.set(task, key); void task.finally(() => this.#tasks.delete(task)).catch(() => {}); return task; }
  private constructor(root: string, state: SessionState, defaults: WorkspaceDefaults, options: { authorizeRead?: (path: string) => Promise<void>; now?: () => number; ttlSeconds?: number; localAttachments?: GatewayLocalAttachments }) { this.#authorizeRead = options.authorizeRead; this.#localAttachments = options.localAttachments; this.#root = root; this.#state = state; this.#defaults = { ...defaults }; this.#now = options.now ?? (() => performance.now() / 1000); this.#ttl = options.ttlSeconds ?? 300; if (!Number.isFinite(this.#ttl) || this.#ttl <= 0) throw new RangeError('invalid media URL lifetime'); }
  static async create(root: string, state: SessionState, defaults: WorkspaceDefaults, options: { authorizeRead?: (path: string) => Promise<void>; now?: () => number; ttlSeconds?: number; localAttachments?: GatewayLocalAttachments; requireSettled?: boolean } = {}): Promise<GatewayMedia> {
    await mkdir(root, { recursive: true, mode: 0o700 }); const path = await realpath(root), journal = join(path, '.pending-media'); await mkdir(journal, { recursive: true, mode: 0o700 });
    let retainedFiles: Set<string> | undefined;
    let scanned = 0; for await (const marker of await opendir(journal)) {
      if (options.requireSettled) throw new GatewayReadError(409, 'Resolve pending attachment recovery before shared cutover');
      if (++scanned > 4096) throw new Error('media journal exceeds capacity'); if (!marker.isFile() || !marker.name.endsWith('.json') || !idPattern.test(marker.name.slice(0, -5))) continue;
      const file = await open(join(journal, marker.name), 'r'); let raw: unknown;
      try { const bytes = Buffer.alloc(4097), read = await file.read(bytes, 0, bytes.length, 0); if (read.bytesRead > 4096) throw new Error('invalid media journal'); raw = JSON.parse(bytes.subarray(0, read.bytesRead).toString()); } finally { await file.close(); }
      if (!object(raw) || typeof raw.key !== 'string' || !websocketSessionKey(raw.key) || typeof raw.generation !== 'string') throw new Error('invalid media journal');
      const id = marker.name.slice(0, -5), header = await state.readHeader(raw.key), records = header?.metadata._ts_gateway_media;
      if (!header || !header.policy.persist || header.generation !== raw.generation || !object(records) || !entry(records[id]) || records[id].generation !== raw.generation) {
        retainedFiles ??= await state.snapshot(async snapshot => {
          const retained = new Set<string>();
          for (const row of await snapshot.all('SELECT key,generation,metadata FROM sessions')) {
            if (typeof row.key !== 'string' || !websocketSessionKey(row.key) || typeof row.generation !== 'string') continue;
            const metadata = parseObject(row.metadata), owned = metadata._ts_gateway_media;
            if (!object(owned) || metadata._webui_preset_draft || metadata.session_type !== undefined && metadata.session_type !== 'conversation') continue;
            for (const [id, value] of Object.entries(owned)) if (idPattern.test(id) && entry(value) && value.generation === row.generation) retained.add(id);
          }
          return retained;
        });
        if (!retainedFiles.has(id)) await remove(join(path, id + '.bin'));
      }
      await remove(join(journal, marker.name));
    }
    return new GatewayMedia(path, state, defaults, options);
  }
  #records(metadata: ConfigObject): ConfigObject { const records = metadata._ts_gateway_media; return object(records) ? records : {}; }
  adoptUpload(uploads: GatewayAttachments, token: string, references: readonly string[], key: string, generation: string): Promise<readonly StagedAttachment[]> {
    return this.#track(uploads.claimUpload(token, references, entries => this.#adopt(entries, key, generation)), key);
  }
  adopt(uploads: GatewayAttachments, owner: object, references: readonly string[], key: string, generation: string, input: (media: readonly StagedAttachment[]) => readonly HistoryFact[]): Promise<readonly StagedAttachment[]> { return this.#track(uploads.claim(owner, references, entries => this.#adopt(entries, key, generation, input)), key); }
  registerPrivate(key: string, generation: string, authorize: () => void): void {
    if (this.#closed || !websocketSessionKey(key) || this.#private.has(key)) throw new GatewayReadError(409, 'private media owner unavailable');
    this.#private.set(key, { generation, authorize, files: new Set() });
  }
  #session(key: string, header: SessionRecord | null, generation: string): SessionRecord {
    if (this.#closed || !header || header.generation !== generation || header.metadata.session_type !== undefined && header.metadata.session_type !== 'conversation' || header.metadata._webui_preset_draft) throw new GatewayReadError(403, 'media scope unavailable');
    if (!header.policy.persist) { const binding = this.#private.get(key); if (!binding || binding.generation !== generation) throw new GatewayReadError(403, 'private media scope unavailable'); binding.authorize(); }
    return header;
  }
  adoptPrivate(uploads: GatewayAttachments, owner: object, references: readonly string[], key: string, generation: string): Promise<readonly StagedAttachment[]> {
    if (this.#private.get(key)?.generation !== generation) return Promise.reject(new GatewayReadError(403, 'private media scope unavailable'));
    return this.#track(uploads.claim(owner, references, entries => this.#adopt(entries, key, generation)), key);
  }
  async revokeSession(key: string): Promise<void> {
    for (const [payload, grant] of this.#issued) if (grant.key === key) this.#issued.delete(payload);
    for (const [controller, actual] of this.#controllers) if (actual === key) controller.abort();
    await Promise.allSettled([...this.#tasks].filter(([, actual]) => actual === key).map(([task]) => task));
    await this.#localAttachments?.revokeSession(key);
  }
  async revokePrivate(key: string): Promise<void> {
    const binding = this.#private.get(key); this.#private.delete(key); await this.revokeSession(key);
    for (const id of binding?.files ?? []) { await remove(join(this.#root, id + '.bin')); await remove(join(this.#root, '.pending-media', id + '.json')); }
  }
  async validateUploaded(uploads: GatewayAttachments, owner: object, references: readonly string[]): Promise<readonly StagedAttachment[]> {
    const entries = uploads.inspect(owner, references); validateGatewayAttachmentBatch(entries);
    for (const source of entries) await this.#validateSource(source); return entries;
  }
  async #validateSource(source: StagedAttachment): Promise<void> {
    const file = await open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await file.stat(), bytes = Buffer.alloc(12), read = await file.read(bytes, 0, bytes.length, 0), head = bytes.subarray(0, read.bytesRead);
      const mime = head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png' : head.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ? 'image/jpeg' : ['GIF87a', 'GIF89a'].includes(head.subarray(0, 6).toString()) ? 'image/gif' : head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : '';
      if (!info.isFile() || info.size !== source.size || (imageMimes.has(source.mime) && mime !== source.mime)) throw new GatewayReadError(400, 'uploaded image MIME does not match its content');
    } finally { await file.close(); }
  }
  async #adopt(entries: readonly StagedAttachment[], key: string, generation: string, input?: (media: readonly StagedAttachment[]) => readonly HistoryFact[]): Promise<readonly StagedAttachment[]> {
    if (this.#closed || !websocketSessionKey(key)) throw new GatewayReadError(403, 'media scope unavailable');
    validateGatewayAttachmentBatch(entries);
    const header = this.#session(key, await this.#state.readHeader(key), generation), binding = header.policy.persist ? undefined : this.#private.get(key)!;
    const scope = await workspaceScopeFromMetadata(header.metadata, this.#defaults), prepared: { id: string; target: string; marker: string; source: StagedAttachment }[] = []; let committed = false;
    if (binding && [...this.#private.values()].reduce((count, owner) => count + owner.files.size, this.#privateReserved) + entries.length > 1024) throw new GatewayReadError(429, 'private media capacity exceeded');
    if (binding) this.#privateReserved += entries.length;
    try {
      for (const source of entries) {
        await this.#validateSource(source);
        const id = randomUUID(), target = join(this.#root, id + '.bin'), marker = join(this.#root, '.pending-media', id + '.json');
        prepared.push({ id, target, marker, source }); await atomicPrivateWrite(marker, JSON.stringify({ key, generation })); await copyFile(source.path, target, constants.COPYFILE_EXCL);
        const file = await open(target, 'r'); try { await file.sync(); } finally { await file.close(); } await fsyncDirectory(this.#root);
      }
      const change = (metadata: ConfigObject) => {
        if (binding) { if (this.#private.get(key) !== binding) throw new GatewayReadError(403, 'private media owner unavailable'); binding.authorize(); }
        if (!isDeepStrictEqual(metadata.workspace_scope, header.metadata.workspace_scope)) throw new GatewayReadError(409, 'workspace scope changed during media admission');
        const records = Object.fromEntries(Object.entries(this.#records(metadata)).filter(([, value]) => !entry(value) || value.generation === generation)); if (Object.keys(records).length + prepared.length > 1024) throw new GatewayReadError(429, 'session media capacity exceeded');
        for (const item of prepared) records[item.id] = { generation, mime: item.source.mime, size: item.source.size, name: item.source.name, scope: scope.metadata() }; metadata._ts_gateway_media = records;
      };
      const adopted = prepared.map(item => ({ path: item.target, mime: item.source.mime, size: item.source.size, name: item.source.name }));
      if (input) await this.#state.appendHistoryAndMutateMetadata(key, input(adopted), change, generation); else await this.#state.mutateMetadata(key, change, { expectedGeneration: generation }); committed = true;
      // Private markers remain until disposal; crash cleanup checks every durable fork owner.
      if (binding) for (const item of prepared) binding.files.add(item.id);
      else await Promise.allSettled(prepared.map(item => remove(item.marker)));
      return adopted;
    } finally { if (binding) this.#privateReserved -= entries.length; if (!committed) for (const item of prepared) { await remove(item.target); await remove(item.marker); } }
  }
  /** A reset withdraws prior resources; only attachments supplied with that reset get fresh authority. */
  async retainResetInput(source: SessionRecord, current: SessionRecord, paths: readonly string[], localPaths: readonly string[]): Promise<ConfigObject[]> {
    const scope = await workspaceScopeFromMetadata(current.metadata, this.#defaults), retained = Object.fromEntries(Object.entries(this.#records(source.metadata)).flatMap(([id, value]) => entry(value) && value.generation === source.generation && paths.includes(join(this.#root, id + '.bin')) ? [[id, { ...value, generation: current.generation }]] : []));
    if (Object.keys(retained).length) await this.#state.mutateMetadata(current.key, metadata => { if (!object(metadata.workspace_scope) || metadata.workspace_scope.project_path !== scope.projectPath || metadata.workspace_scope.access_mode !== scope.accessMode) throw new GatewayReadError(409, 'workspace scope changed during reset'); metadata._ts_gateway_media = retained; }, { expectedGeneration: current.generation });
    return this.descriptors(current.key, current.generation, await this.#state.readMetadata(current.key) ?? current.metadata, paths, localPaths);
  }
  /** Immutable backing bytes can be shared; each fork gets its own generation-bound authority. */
  forkMetadata(source: SessionRecord, target: SessionRecord): ConfigObject {
    const metadata = { ...target.metadata }; delete metadata._ts_gateway_media;
    const sourceRecords = this.#records(source.metadata); if (!Object.keys(sourceRecords).length) return metadata;
    const paths = new Set<string>();
    for (const message of target.messages) {
      if (message.role !== 'user') continue;
      if (Array.isArray(message.media)) for (const path of message.media) if (typeof path === 'string') paths.add(path);
      const text = typeof message.content === 'string' ? [message.content] : Array.isArray(message.content) ? message.content.flatMap(block => object(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []) : [];
      for (const part of text) for (const line of part.split('\n')) if (line.startsWith('[Attachment: ') && line.endsWith(']')) paths.add(line.slice(13, -1));
    }
    const records: ConfigObject = {};
    for (const [id, value] of Object.entries(sourceRecords)) if (idPattern.test(id) && paths.has(join(this.#root, id + '.bin'))) {
      if (!entry(value) || value.generation !== source.generation) throw new GatewayReadError(403, 'fork media scope unavailable');
      records[id] = { ...value, generation: target.generation };
    }
    if (Object.keys(records).length) metadata._ts_gateway_media = records;
    return metadata;
  }
  async descriptors(key: string, generation: string, metadata: ConfigObject, paths: readonly string[], localPaths: readonly string[] = []): Promise<ConfigObject[]> {
    if (this.#closed || !websocketSessionKey(key)) throw new GatewayReadError(403, 'media scope unavailable');
    const scope = await workspaceScopeFromMetadata(metadata, this.#defaults), records = this.#records(metadata), result: ConfigObject[] = [];
    for (const path of paths) {
      const found = Object.entries(records).find(([id]) => idPattern.test(id) && join(this.#root, id + '.bin') === path);
      if (!found && localPaths.includes(path) && this.#localAttachments) {
        try {
          const local = await this.#localAttachments.inspect(this, key, path, async signal => {
            const current = this.#session(key, await this.#state.readHeader(key, signal), generation);
            return { scope: await workspaceScopeFromMetadata(current.metadata, this.#defaults), generation };
          });
          result.push({ url: local.url, mime: local.mime, name: local.name, kind: local.kind });
        } catch (error) {
          if (!(error instanceof GatewayReadError) || ![400, 403, 404].includes(error.status)) throw error;
          const mime = localAttachmentMime(path) ?? 'application/octet-stream';
          result.push({ url: '', mime, name: basename(path), kind: mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'file' });
        }
        continue;
      }
      if (!found || !entry(found[1]) || found[1].generation !== generation || found[1].scope.project_path !== scope.projectPath || found[1].scope.access_mode !== scope.accessMode) throw new GatewayReadError(403, 'media scope unavailable');
      const [id, value] = found;
      for (const [payload, grant] of this.#issued) if (this.#now() > grant.expires) this.#issued.delete(payload);
      if (this.#issued.size >= 10000) throw new GatewayReadError(503, 'media URL capacity exceeded');
      const payload = Buffer.from(JSON.stringify({ id, key, generation, nonce: randomBytes(8).toString('hex') })).toString('base64url'), signature = createHmac('sha256', this.#secret).update(payload).digest('base64url'); this.#issued.set(payload, { key, expires: this.#now() + this.#ttl });
      result.push({ url: `/api/media/${signature}/${payload}`, mime: value.mime, name: value.name, kind: value.mime.startsWith('image/') ? 'image' : value.mime.startsWith('video/') ? 'video' : 'file' });
    }
    return result;
  }
  serve(signature: string, payload: string, response: ServerResponse): Promise<void> { return this.#track(this.#serve(signature, payload, response), this.#issued.get(payload)?.key); }
  async #serve(signature: string, payload: string, response: ServerResponse): Promise<void> {
    const denied = () => new GatewayReadError(403, 'media URL unavailable');
    if (this.#closed || !/^[A-Za-z0-9_-]{43}$/.test(signature) || !/^[A-Za-z0-9_-]{1,2048}$/.test(payload) || !this.#issued.has(payload) || this.#now() > this.#issued.get(payload)!.expires) throw denied();
    const expected = createHmac('sha256', this.#secret).update(payload).digest(), actual = Buffer.from(signature, 'base64url'); if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw denied();
    const raw: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString()); if (!object(raw) || typeof raw.id !== 'string' || !idPattern.test(raw.id) || typeof raw.key !== 'string' || !websocketSessionKey(raw.key) || typeof raw.generation !== 'string') throw denied();
    const header = this.#session(raw.key, await this.#state.readHeader(raw.key), raw.generation);
    const value = this.#records(header.metadata)[raw.id]; if (!entry(value) || value.generation !== raw.generation) throw denied(); const scope = await workspaceScopeFromMetadata(header.metadata, this.#defaults); if (value.scope.project_path !== scope.projectPath || value.scope.access_mode !== scope.accessMode) throw denied();
    if (this.#closed || !this.#issued.has(payload)) throw denied();
    const controller = new AbortController(), abort = () => controller.abort(); this.#controllers.set(controller, raw.key); response.once('close', abort);
    let file; try {
      const path = join(this.#root, raw.id + '.bin'); await this.#authorizeRead?.(path);
      file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); const info = await file.stat(); if (!info.isFile() || info.nlink !== 1 || info.size !== value.size || this.#closed || !this.#issued.has(payload) || this.#now() > this.#issued.get(payload)!.expires) throw denied();
      response.strictContentLength = true; response.writeHead(200, { 'Content-Type': value.mime, 'Content-Length': value.size, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Referrer-Policy': 'no-referrer', 'Content-Disposition': `${value.mime.startsWith('image/') || value.mime.startsWith('video/') ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(value.name)}` });
      const stream = file.createReadStream({ autoClose: false, signal: controller.signal, start: 0, end: value.size - 1 });
      for await (const chunk of stream) { controller.signal.throwIfAborted(); if (!response.write(chunk)) await once(response, 'drain', { signal: controller.signal }); } response.end();
    } catch (error) { if (!response.headersSent && !response.destroyed) throw error instanceof GatewayReadError ? error : denied(); response.destroy(); }
    finally { response.off('close', abort); this.#controllers.delete(controller); if (file) await file.close(); }
  }
  async close(): Promise<void> { this.#closed = true; this.#issued.clear(); for (const controller of this.#controllers.keys()) controller.abort(); await Promise.allSettled([...this.#tasks.keys(), ...[...this.#private.keys()].map(key => this.revokePrivate(key)), this.#localAttachments?.revokeOwner(this)]); }
}
