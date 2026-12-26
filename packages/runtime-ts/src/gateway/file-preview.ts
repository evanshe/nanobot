import { stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, extname, relative, sep } from 'node:path';
import { unescape } from 'node:querystring';
import { ReadableFile, NotRegularFileError } from '../execution/file-handles.ts';
import { stripPythonWhitespace } from '../agent/skills.ts';
import { resolveAllowedPath, isPathWithin, WorkspaceBoundaryError } from '../security/paths.ts';
import { defaultWorkspaceScope, validateWorkspaceScopePayload, WorkspaceScopeError } from '../security/workspace.ts';
import type { WorkspaceDefaults, WorkspaceScope } from '../security/workspace.ts';
import type { SessionState } from '../session/state.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { GatewayReadError, websocketSessionKey } from './reads.ts';
const textLimit = 384 * 1024, imageLimit = 8 * 1024 * 1024;
const languages: Record<string, string> = { cjs: 'javascript', css: 'css', cts: 'typescript', html: 'html', js: 'javascript', json: 'json', jsonl: 'json', jsx: 'jsx', md: 'markdown', mdx: 'markdown', mjs: 'javascript', mts: 'typescript', py: 'python', pyi: 'python', scss: 'scss', sh: 'bash', toml: 'toml', ts: 'typescript', tsx: 'tsx', yaml: 'yaml', yml: 'yaml' };
function mime(bytes: Buffer): string | null { if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'; if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg'; if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif'; return bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP' ? 'image/webp' : null; }
function clean(raw: string): string {
  let value = stripPythonWhitespace(raw);
  if (value.startsWith('file://')) { try { value = new URL(value).pathname; } catch { throw new GatewayReadError(400, 'invalid path'); } value = unescape(value); if (/^\/[A-Za-z]:[\\/]/.test(value)) value = value.slice(1); } else value = unescape(value);
  value = stripPythonWhitespace(value.split('?', 1)[0].split('#', 1)[0]); if (!/^[A-Za-z]:[\\/]/.test(value)) value = value.replace(/:\d+(?::\d+)?$/, ''); return value;
}
async function bytes(handle: FileHandle, maximum: number, signal: AbortSignal): Promise<Buffer> {
  const parts: Buffer[] = []; let size = 0;
  while (size < maximum) { signal.throwIfAborted(); const buffer = Buffer.allocUnsafe(Math.min(65536, maximum - size)), result = await handle.read(buffer, 0, buffer.length, null); signal.throwIfAborted(); if (!result.bytesRead) break; size += result.bytesRead; parts.push(buffer.subarray(0, result.bytesRead)); }
  return Buffer.concat(parts, size);
}
/** Read-only source/raster owner; every opened descriptor closes before settlement. */
export class GatewayFilePreviews {
  readonly #state: SessionState; readonly #defaults: WorkspaceDefaults; readonly #authorizeRead?: (path: string) => Promise<void>; readonly #media?: string; readonly #pending = new Map<Promise<ConfigObject>, AbortController>(); #closed = false;
  constructor(state: SessionState, defaults: WorkspaceDefaults, options: { mediaDirectory?: string; authorizeRead?: (path: string) => Promise<void> } = {}) { this.#state = state; this.#defaults = { ...defaults, environment: { ...defaults.environment } }; this.#media = options.mediaDirectory; this.#authorizeRead = options.authorizeRead; }
  #operation(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<ConfigObject>): Promise<ConfigObject> {
    if (this.#closed) return Promise.reject(new GatewayReadError(503, 'file preview owner is closing'));
    if (this.#pending.size >= 8) return Promise.reject(new GatewayReadError(503, 'too many file previews'));
    const controller = new AbortController(), abort = () => controller.abort(signal?.reason); if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    const task = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return work(controller.signal); }).then(result => { controller.signal.throwIfAborted(); return result; }).finally(() => { signal?.removeEventListener('abort', abort); this.#pending.delete(task); }); this.#pending.set(task, controller); return task;
  }
  forSession(key: string, query: URLSearchParams, signal?: AbortSignal): Promise<ConfigObject> {
    query = new URLSearchParams(query);
    return this.#operation(signal, async owned => {
      if (!websocketSessionKey(key)) throw new GatewayReadError(404, 'session not found'); const header = await this.#state.readHeader(key, owned);
      if (!header || !header.policy.persist || header.metadata._webui_preset_draft || header.metadata.session_type !== undefined && header.metadata.session_type !== 'conversation') throw new GatewayReadError(404, 'session not found');
      let scope: WorkspaceScope; try { scope = await validateWorkspaceScopePayload(header.metadata.workspace_scope, this.#defaults); } catch (error) { if (error instanceof WorkspaceScopeError) throw new GatewayReadError(400, 'invalid session workspace scope'); throw error; }
      await this.#ceiling(scope); return this.#preview(scope, query, owned);
    });
  }
  forScope(scope: WorkspaceScope, query: URLSearchParams, signal?: AbortSignal): Promise<ConfigObject> { query = new URLSearchParams(query); return this.#operation(signal, async owned => { await this.#ceiling(scope); return this.#preview(scope, query, owned); }); }
  async #ceiling(scope: WorkspaceScope): Promise<void> {
    const baseline = await defaultWorkspaceScope(this.#defaults.defaultWorkspace, this.#defaults.defaultRestrictToWorkspace, this.#defaults);
    if (!this.#defaults.authorizeProject && baseline.restrictToWorkspace && (!scope.restrictToWorkspace || !await isPathWithin(scope.projectPath, baseline.projectPath, this.#defaults))) throw new GatewayReadError(403, 'file is outside the current workspace');
  }
  async #preview(scope: WorkspaceScope, query: URLSearchParams, signal: AbortSignal): Promise<ConfigObject> {
    const metadata = query.get('metadata') === '1', probe = query.get('probe') === '1';
    try {
      if ([...query.keys()].some(key => !['path', 'probe', 'metadata'].includes(key) || query.getAll(key).length !== 1)) throw new GatewayReadError(400, 'invalid preview query');
      const path = clean(query.get('path') ?? ''); if (!path) throw new GatewayReadError(400, 'missing path'); if ([...path].length > 4096) throw new GatewayReadError(400, 'path is too long'); if (path.includes('\0')) throw new GatewayReadError(400, 'invalid path'); signal.throwIfAborted();
      let resolved: string;
      try { resolved = await resolveAllowedPath(path, { workspace: scope.projectPath, allowedRoot: scope.restrictToWorkspace ? scope.projectPath : null, extraAllowedRoots: scope.restrictToWorkspace && this.#media ? [this.#media] : [], strict: true, home: this.#defaults.home }); } catch (error) { if (error instanceof WorkspaceBoundaryError) throw new GatewayReadError(403, 'file is outside the current workspace'); throw error; }
      await this.#authorizeRead?.(resolved);
      const info = await stat(resolved); if (!info.isFile()) throw new GatewayReadError(404, 'file not found'); const inside = await isPathWithin(resolved, scope.projectPath), local = relative(scope.projectPath, resolved).split(sep).join('/');
      if (metadata) return { path: resolved, relative_path: inside ? local : null };
      return await new ReadableFile(resolved, info).withOpen<ConfigObject>(async (handle, size): Promise<ConfigObject> => {
        signal.throwIfAborted(); const prefix = await bytes(handle, probe ? 4096 : 12, signal), type = mime(prefix);
        if (type && size > imageLimit) throw new GatewayReadError(413, 'image is too large to preview (maximum 8 MiB)');
        if (probe) { if (!type && prefix.includes(0)) throw new GatewayReadError(415, 'binary files cannot be previewed'); return { available: true }; }
        const maximum = type ? imageLimit : textLimit, raw = Buffer.concat([prefix, await bytes(handle, Math.max(0, maximum + 1 - prefix.length), signal)]), common = { path: resolved, display_path: inside ? local : resolved, project_path: scope.projectPath, size: (await handle.stat()).size };
        if (type) { if (raw.length > imageLimit) throw new GatewayReadError(413, 'image is too large to preview (maximum 8 MiB)'); return { ...common, kind: 'image', mime_type: type, data_url: `data:${type};base64,${raw.toString('base64')}` }; }
        if (raw.subarray(0, 4096).includes(0)) throw new GatewayReadError(415, 'binary files cannot be previewed'); const suffix = extname(resolved).slice(1).toLowerCase(); return { ...common, kind: 'text', language: basename(resolved).toLowerCase() === 'dockerfile' ? 'dockerfile' : (Object.hasOwn(languages, suffix) ? languages[suffix] : suffix || 'text'), content: raw.subarray(0, textLimit).toString('utf8'), truncated: raw.length > textLimit };
      });
    } catch (error) {
      let failure: GatewayReadError;
      if (error instanceof GatewayReadError) failure = error;
      else if (error instanceof NotRegularFileError) failure = new GatewayReadError(404, 'file not found');
      else { const code = (error as NodeJS.ErrnoException).code; if (signal.aborted) throw error; failure = new GatewayReadError(['ENOENT', 'ENOTDIR'].includes(code ?? '') ? 404 : ['EACCES', 'EPERM'].includes(code ?? '') ? 403 : ['ELOOP', 'ENAMETOOLONG', 'EINVAL'].includes(code ?? '') ? 400 : 500, ['ENOENT', 'ENOTDIR'].includes(code ?? '') ? 'file not found' : ['EACCES', 'EPERM'].includes(code ?? '') ? 'file is not readable' : ['ELOOP', 'ENAMETOOLONG', 'EINVAL'].includes(code ?? '') ? 'invalid path' : 'failed to read file'); }
      if (probe && !metadata && [400, 403, 404, 413, 415].includes(failure.status)) return { available: false }; throw failure;
    }
  }
  async close(): Promise<void> { this.#closed = true; for (const controller of this.#pending.values()) controller.abort(new DOMException('File preview owner closed', 'AbortError')); await Promise.allSettled([...this.#pending.keys()]); }
}
