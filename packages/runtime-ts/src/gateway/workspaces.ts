import { mkdir, open, opendir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse } from 'node:path';
import { hostname, platform } from 'node:os';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { atomicPrivateWrite } from '../session/files.ts';
import { validateWorkspaceScopePayload, buildWorkspaceScope } from '../security/workspace.ts';
import type { WorkspaceDefaults } from '../security/workspace.ts';
import { expandPolicyUser } from '../security/paths.ts';
import { GatewayReadError } from './reads.ts';
import folding from './casefold.json' with { type: 'json' };
const foldTable: Readonly<Record<string, string>> = folding;
const fold = (value: string) => [...value].map(char => foldTable[char] ?? char).join('');
const system = () => ({ host: hostname(), platform: ({ linux: 'Linux', darwin: 'Darwin', win32: 'Windows' } as Record<string, string>)[platform()] ?? platform() });
function normalize(raw: ConfigObject): ConfigObject {
  const paths = (value: unknown, maximum: number): string[] => [...new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !item.includes('\0') && isAbsolute(item)) : [])].slice(0, maximum);
  return { schema_version: 1, default_access_mode: ['default', 'full'].includes(String(raw.default_access_mode)) ? raw.default_access_mode : 'default', updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : null, recent_projects: paths(raw.recent_projects, 20), favorite_projects: paths(raw.favorite_projects, 40) };
}
const directories = (paths: unknown): ConfigObject[] => Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string').map(path => ({ name: basename(path) || path, path })) : [];
/** Owner-authorized project selection is separate from agent tool workspace authority. */
export class GatewayWorkspaces {
  readonly #authorizeRead?: (path: string) => Promise<void>; readonly #path: string; readonly #defaults: WorkspaceDefaults; #tail: Promise<unknown> = Promise.resolve();
  constructor(path: string, defaults: WorkspaceDefaults, authorizeRead?: (path: string) => Promise<void>) { this.#authorizeRead = authorizeRead; this.#path = path; this.#defaults = { ...defaults }; }
  #serial<T>(operation: () => Promise<T>): Promise<T> { const task = this.#tail.catch(() => {}).then(operation); this.#tail = task; return task; }
  async #read(): Promise<ConfigObject> {
    let file; try { file = await open(this.#path, 'r'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return normalize({}); throw error; }
    try {
      const buffer = Buffer.alloc(128 * 1024 + 1); let size = 0;
      while (size < buffer.length) { const read = await file.read(buffer, size, buffer.length - size, size); if (!read.bytesRead) break; size += read.bytesRead; }
      if (size > 128 * 1024) throw new GatewayReadError(400, 'workspace state is too large');
      const value: unknown = JSON.parse(buffer.subarray(0, size).toString()); if (!object(value)) throw new GatewayReadError(400, 'workspace state must be an object'); return normalize(value);
    } finally { await file.close(); }
  }
  async #write(state: ConfigObject): Promise<void> {
    const encoded = JSON.stringify({ ...normalize(state), updated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') }, null, 2) + '\n';
    if (Buffer.byteLength(encoded) > 128 * 1024) throw new GatewayReadError(400, 'workspace state is too large');
    await mkdir(dirname(this.#path), { recursive: true }); await atomicPrivateWrite(this.#path, encoded);
  }
  payload(): Promise<ConfigObject> { return this.#serial(async () => {
    const state = await this.#read(), mode = state.default_access_mode === 'full' || state.default_access_mode === 'default' && !this.#defaults.defaultRestrictToWorkspace ? 'full' : 'restricted';
    const scope = await buildWorkspaceScope(this.#defaults.defaultWorkspace, mode, { ...this.#defaults, sourceChannel: 'websocket' }), host = system();
    return { schema_version: 1, default_access_mode: state.default_access_mode, default_scope: scope.payload(), host: { name: host.host, platform: host.platform }, favorite_projects: directories(state.favorite_projects), recent_projects: directories(state.recent_projects), controls: { can_change_project: true, can_browse_directories: true, can_resolve_project: true, can_manage_favorites: true } };
  }); }
  defaultRestrictToWorkspace(): Promise<boolean> { return this.#serial(async () => { const state = await this.#read(); return state.default_access_mode === 'full' ? false : this.#defaults.defaultRestrictToWorkspace; }); }
  setDefaultAccessMode(mode: 'default' | 'full'): Promise<void> { return this.#serial(async () => { const state = await this.#read(); if (state.default_access_mode !== mode) { state.default_access_mode = mode; await this.#write(state); } }); }
  resolveProject(payload: ConfigObject): Promise<ConfigObject> { return this.#serial(async () => {
    if (Object.keys(payload).some(key => key !== 'path') || typeof payload.path !== 'string' || !payload.path.trim()) throw new GatewayReadError(400, 'project_path must be a nonempty string');
    const scope = await validateWorkspaceScopePayload({ project_path: payload.path.trim(), access_mode: 'restricted' }, this.#defaults), state = await this.#read();
    const recent = [scope.projectPath, ...directories(state.recent_projects).map(item => String(item.path)).filter(path => path !== scope.projectPath)].slice(0, 20);
    if (JSON.stringify(recent) !== JSON.stringify(state.recent_projects)) { state.recent_projects = recent; await this.#write(state); }
    return { path: scope.projectPath, name: scope.projectName };
  }); }
  favorite(payload: ConfigObject): Promise<ConfigObject> { return this.#serial(async () => {
    if (Object.keys(payload).some(key => !['path', 'pinned'].includes(key)) || typeof payload.path !== 'string' || !payload.path.trim() || payload.path.includes('\0')) throw new GatewayReadError(400, 'path must be a nonempty directory path');
    if (typeof payload.pinned !== 'boolean') throw new GatewayReadError(400, 'pinned must be a boolean');
    const path = payload.pinned ? (await validateWorkspaceScopePayload({ project_path: payload.path.trim(), access_mode: 'restricted' }, this.#defaults)).projectPath : payload.path.trim();
    const state = await this.#read(), favorites = directories(state.favorite_projects).map(item => String(item.path)), equal = (item: string) => platform() === 'win32' ? item.toLowerCase() === path.toLowerCase() : item === path;
    const existing = favorites.findIndex(equal);
    if (payload.pinned && existing < 0) { if (favorites.length >= 40) throw new GatewayReadError(400, 'at most 40 favorite folders can be pinned'); favorites.push(path); state.favorite_projects = favorites; await this.#write(state); }
    else if (!payload.pinned && existing >= 0) { favorites.splice(existing, 1); state.favorite_projects = favorites; await this.#write(state); }
    return { favorite_projects: directories(favorites) };
  }); }
  async browse(query: URLSearchParams, signal?: AbortSignal): Promise<ConfigObject> {
    const raw = query.get('path') || this.#defaults.defaultWorkspace;
    if (raw.includes('\0')) throw new GatewayReadError(400, 'path contains invalid characters');
    let path = await expandPolicyUser(raw, this.#defaults.home); if (!isAbsolute(path)) throw new GatewayReadError(400, 'path must be absolute');
    let partial = false, prefix = ''; const entries: ConfigObject[] = [], needle = fold(query.get('q') ?? '');
    try {
      if (query.get('partial') === '1') { let directory = false; try { directory = (await stat(path)).isDirectory(); } catch (error) { if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; } if (!directory) { prefix = fold(basename(path)); path = dirname(path); partial = true; } }
      path = await realpath(path); await this.#authorizeRead?.(path);
      for await (const entry of await opendir(path)) {
        signal?.throwIfAborted(); const folded = fold(entry.name);
        if (!folded.startsWith(prefix) || !folded.includes(needle) || query.get('hidden') !== '1' && !prefix.startsWith('.') && entry.name.startsWith('.')) continue;
        const target = join(path, entry.name); try { await this.#authorizeRead?.(target); } catch (error) { if (error instanceof GatewayReadError && error.status === 403) continue; throw error; } let directory = entry.isDirectory(); if (entry.isSymbolicLink()) { try { directory = (await stat(target)).isDirectory(); } catch { continue; } } if (!directory) continue;
        entries.push({ name: entry.name, path: target }); entries.sort((a, b) => fold(String(a.name)) < fold(String(b.name)) ? -1 : fold(String(a.name)) > fold(String(b.name)) ? 1 : 0); if (entries.length > 501) entries.pop();
      }
      let parent: string | null = path === parse(path).root ? null : dirname(path); if (parent) try { await this.#authorizeRead?.(parent); } catch (error) { if (error instanceof GatewayReadError && error.status === 403) parent = null; else throw error; }
      return { path, parent, entries: entries.slice(0, 500), partial, truncated: entries.length > 500, ...system() };
    } catch (error) { if (error instanceof GatewayReadError) throw error; if (signal?.aborted) throw signal.reason; throw new GatewayReadError((error as NodeJS.ErrnoException).code === 'EACCES' ? 403 : 400, (error as NodeJS.ErrnoException).code === 'EACCES' ? 'directory is not accessible' : 'directory was not found or could not be listed'); }
  }
  async drain(): Promise<void> { await Promise.allSettled([this.#tail]); }
}
