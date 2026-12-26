import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { ServerResponse } from 'node:http';
import { ReadableFile, NotRegularFileError, fileErrorCode } from '../execution/file-handles.ts';
import { resolveAllowedPath, WorkspaceBoundaryError } from '../security/paths.ts';
import type { WorkspaceScope } from '../security/workspace.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { GatewayReadError } from './reads.ts';
import catalog from './local-attachment-mimes.json' with { type: 'json' };
export type AttachmentScopeGrant = Readonly<{ scope: WorkspaceScope; generation: string | null }>;
export type AttachmentScopeReader = (signal: AbortSignal) => Promise<AttachmentScopeGrant>;
export type LocalAttachmentMetadata = { path: string; name: string; size: number; mime: string; kind: 'image' | 'video' | 'file'; url: string };
type Lease = { owner: object; session: string; path: string; name: string; mime: string; project: string; access: string; generation: string | null; scope: AttachmentScopeReader; expires: number };
const types: Readonly<Record<string, string>> = catalog.types, overrides: Readonly<Record<string, string>> = catalog.overrides, suffixes: Readonly<Record<string, string>> = catalog.suffixes;
const encodings = new Set(catalog.encodings);
export function localAttachmentMime(path: string): string | undefined {
  path = basename(path); let suffix = extname(path); if (overrides[suffix.toLowerCase()]) return overrides[suffix.toLowerCase()];
  while (suffixes[suffix.toLowerCase()]) { path = path.slice(0, -suffix.length) + suffixes[suffix.toLowerCase()]; suffix = extname(path); }
  if (encodings.has(suffix)) suffix = extname(path.slice(0, -suffix.length)).toLowerCase();
  return types[suffix.toLowerCase()];
}
function failure(error: unknown): GatewayReadError {
  if (error instanceof GatewayReadError) return error;
  if (error instanceof WorkspaceBoundaryError) return new GatewayReadError(403, 'file is outside the current workspace');
  if (error instanceof NotRegularFileError) return new GatewayReadError(400, 'attachment must be a regular file');
  const code = fileErrorCode(error);
  return new GatewayReadError(['ENOENT', 'ENOTDIR'].includes(code ?? '') ? 404 : ['EACCES', 'EPERM'].includes(code ?? '') ? 403 : 400, ['ENOENT', 'ENOTDIR'].includes(code ?? '') ? 'file not found' : ['EACCES', 'EPERM'].includes(code ?? '') ? 'file is not readable' : 'invalid path');
}
/** Uncached metadata reads and opaque, connection-owned local data URLs; never copies file bodies. */
export class GatewayLocalAttachments {
  readonly #leases = new Map<string, Lease>(); readonly #pending = new Map<Promise<unknown>, { owner: object; controller: AbortController; session: string | null }>();
  readonly #authorizeRead?: (path: string) => Promise<void>; readonly #mediaDirectory?: string; readonly #home?: string; readonly #now: () => number; readonly #ttl: number; #closing?: Promise<void>;
  constructor(options: { authorizeRead?: (path: string) => Promise<void>; mediaDirectory?: string; home?: string; now?: () => number; ttlSeconds?: number } = {}) { this.#authorizeRead = options.authorizeRead; this.#mediaDirectory = options.mediaDirectory; this.#home = options.home; this.#now = options.now ?? (() => performance.now() / 1000); this.#ttl = options.ttlSeconds ?? 300; if (!Number.isFinite(this.#ttl) || this.#ttl <= 0) throw new RangeError('invalid local media lifetime'); }
  #run<T>(owner: object, work: (signal: AbortSignal, cancel: () => void) => Promise<T>, session: string | null): Promise<T> {
    if (this.#closing) return Promise.reject(new GatewayReadError(503, 'local attachment owner is closing'));
    if (this.#pending.size >= 16) return Promise.reject(new GatewayReadError(503, 'too many local attachment reads'));
    const controller = new AbortController(), task = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return work(controller.signal, () => controller.abort()); }).then(value => { controller.signal.throwIfAborted(); return value; }).finally(() => this.#pending.delete(task)); this.#pending.set(task, { owner, controller, session }); return task;
  }
  async #path(path: string, scope: WorkspaceScope): Promise<string> { const resolved = await resolveAllowedPath(path, { workspace: scope.projectPath, allowedRoot: scope.restrictToWorkspace ? scope.projectPath : null, extraAllowedRoots: scope.restrictToWorkspace && this.#mediaDirectory ? [this.#mediaDirectory] : [], strict: true, home: this.#home }); await this.#authorizeRead?.(resolved); return resolved; }
  inspect(owner: object, session: string | null, raw: string, readScope: AttachmentScopeReader): Promise<LocalAttachmentMetadata> {
    return this.#run(owner, async signal => {
      try {
        const path = stripPythonWhitespace(raw); if (!path) throw new GatewayReadError(400, 'missing path'); if ([...path].length > 4096) throw new GatewayReadError(400, 'path is too long'); if (path.includes('\0')) throw new GatewayReadError(400, 'invalid path');
        const grant = await readScope(signal), resolved = await this.#path(path, grant.scope), info = await stat(resolved); if (!info.isFile()) throw new GatewayReadError(404, 'file not found');
        const result = await new ReadableFile(resolved, info).withOpen<LocalAttachmentMetadata>(async (_handle, size) => { signal.throwIfAborted(); if (!size) throw new GatewayReadError(400, 'Empty files cannot be attached'); const mime = localAttachmentMime(resolved); if (!mime) throw new GatewayReadError(400, 'Unsupported attachment MIME'); if (!Number.isSafeInteger(size)) throw new GatewayReadError(400, 'invalid attachment size'); return { path: resolved, name: basename(resolved), size, mime, kind: mime.startsWith('video/') ? 'video' : mime.startsWith('image/') ? 'image' : 'file', url: '' }; });
        const current = await readScope(signal); signal.throwIfAborted(); if (current.scope.projectPath !== grant.scope.projectPath || current.scope.accessMode !== grant.scope.accessMode || current.generation !== grant.generation) throw new GatewayReadError(409, 'attachment scope changed during inspection');
        if (session) {
          for (const [token, lease] of this.#leases) if (this.#now() > lease.expires) this.#leases.delete(token);
          if (this.#leases.size >= 4096) throw new GatewayReadError(503, 'too many local attachment URLs');
          const token = randomBytes(32).toString('base64url'); this.#leases.set(token, { owner, session, path: resolved, name: result.name, mime: result.mime, project: grant.scope.projectPath, access: grant.scope.accessMode, generation: grant.generation, scope: readScope, expires: this.#now() + this.#ttl }); result.url = '/api/media/local/' + token;
        }
        return result;
      } catch (error) { signal.throwIfAborted(); throw failure(error); }
    }, session);
  }
  serve(token: string, response: ServerResponse): Promise<void> {
    const lease = /^[A-Za-z0-9_-]{43}$/.test(token) ? this.#leases.get(token) : undefined;
    if (!lease || this.#now() > lease.expires) return Promise.reject(new GatewayReadError(403, 'local media URL unavailable'));
    return this.#run(lease.owner, async (signal, cancel) => {
      const denied = () => new GatewayReadError(403, 'local media URL unavailable'), abort = () => { if (!response.writableFinished) cancel(); }; response.once('close', abort);
      try {
        const grant = await lease.scope(signal); if (grant.scope.projectPath !== lease.project || grant.scope.accessMode !== lease.access || lease.generation !== null && grant.generation !== lease.generation || this.#leases.get(token) !== lease || this.#now() > lease.expires) throw denied();
        const resolved = await this.#path(lease.path, grant.scope); if (resolved !== lease.path) throw denied(); const info = await stat(resolved); if (!info.isFile()) throw denied();
        await new ReadableFile(resolved, info).withOpen(async (handle, size) => {
          signal.throwIfAborted(); if (!Number.isSafeInteger(size) || this.#leases.get(token) !== lease) throw denied();
          const inline = lease.mime.startsWith('image/') || lease.mime.startsWith('video/'); response.strictContentLength = true; response.writeHead(200, { 'Content-Type': lease.mime, 'Content-Length': size, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Referrer-Policy': 'no-referrer', 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(lease.name)}` });
          if (size === 0) { response.end(); return; }
          for await (const chunk of handle.createReadStream({ autoClose: false, signal, start: 0, end: size - 1 })) { signal.throwIfAborted(); if (!response.write(chunk)) await once(response, 'drain', { signal }); } response.end();
        });
      } catch (error) { if (!response.headersSent && !response.destroyed) throw denied(); response.destroy(); }
      finally { response.off('close', abort); }
    }, lease.session);
  }
  async #revoke(matches: (lease: Lease) => boolean, pendingMatches: (operation: { owner: object; session: string | null }) => boolean): Promise<void> { for (const [token, lease] of this.#leases) if (matches(lease)) this.#leases.delete(token); const pending = [...this.#pending].filter(([, operation]) => pendingMatches(operation)); for (const [, operation] of pending) operation.controller.abort(); await Promise.allSettled(pending.map(([task]) => task)); }
  revokeOwner(owner: object): Promise<void> { return this.#revoke(lease => lease.owner === owner, operation => operation.owner === owner); }
  revokeSession(key: string): Promise<void> { return this.#revoke(lease => lease.session === key, operation => operation.session === key); }
  close(): Promise<void> { this.#closing ??= (async () => { this.#leases.clear(); for (const operation of this.#pending.values()) operation.controller.abort(); await Promise.allSettled([...this.#pending.keys()]); })(); return this.#closing; }
}
