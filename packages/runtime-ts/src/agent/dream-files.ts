import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readlink, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { object } from '../config/decoder.ts';
import { atomicPrivateWrite, fsyncDirectory, withNamespaceLock } from '../session/files.ts';
import { canonicalStoragePath } from '../session/location.ts';

export type DreamChange = Readonly<{ path: string; before: string | null; after: string | null }>;
export type DreamRevision = Readonly<{ id: string; time: string; operation: 'manual' | 'scheduled' | 'restore'; changes: readonly DreamChange[] }>;
type Transaction = Readonly<{ cursor: number; revision?: DreamRevision }>;
type State = { version: 1; revisions: DreamRevision[]; pending?: Transaction };
type DreamFilesOptions = {
  workspace: string; stateRoot: string; write: (path: string) => Promise<void>; storage: (path: string) => Promise<void>;
};

const fileLimit = 64_000;
const stateLimit = 64 * 1024 * 1024;
const temporaryNameOverhead = 38; // .<name>.<32 hex digits>.tmp
const textDecoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
export const missingDreamFile = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'ENOENT';
const nonNegative = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function dreamMemoryPath(path: string): boolean {
  const segments = path.split('/');
  if (segments.some(part => !part || part.startsWith('.') || /[\u0000-\u001f\\]/u.test(part) || Buffer.byteLength(part) > 255) ||
      Buffer.byteLength(segments.at(-1) ?? '') + temporaryNameOverhead > 255) return false;
  return ['SOUL.md', 'USER.md', 'memory/MEMORY.md'].includes(path) ||
    segments.length >= 3 && (segments[0] === 'skills' || segments[0] === 'memory' && segments[1] === 'wiki');
}
function validText(value: unknown): value is string | null {
  return value === null || typeof value === 'string' && Buffer.byteLength(value) <= fileLimit && !/[\u0000\uD800-\uDFFF]/u.test(value);
}
function digest(revision: Omit<DreamRevision, 'id'>): string {
  return createHash('sha256').update(JSON.stringify([revision.time, revision.operation, revision.changes])).digest('hex');
}
function validatedRevision(value: unknown): DreamRevision {
  if (!object(value) || typeof value.id !== 'string' || typeof value.time !== 'string' ||
    !['manual', 'scheduled', 'restore'].includes(String(value.operation)) || !Array.isArray(value.changes) ||
    !value.changes.length || value.changes.length > 32) throw new Error('Invalid Dream revision');
  const changes: DreamChange[] = value.changes.map(change => {
    if (!object(change) || typeof change.path !== 'string' || !dreamMemoryPath(change.path) ||
        !validText(change.before) || !validText(change.after) || change.before === change.after) throw new Error('Invalid Dream change');
    return { path: change.path, before: change.before, after: change.after };
  });
  const revision = { id: value.id, time: value.time, operation: value.operation as DreamRevision['operation'], changes };
  const paths = new Set(changes.map(change => change.path));
  if (paths.size !== changes.length || digest(revision) !== value.id) throw new Error('Invalid Dream revision identity');
  for (const path of paths) {
    let parent = dirname(path);
    while (parent !== '.') {
      if (paths.has(parent)) throw new Error('Dream files cannot also be ancestor directories');
      parent = dirname(parent);
    }
  }
  return revision;
}

export async function openDreamFile(path: string): Promise<FileHandle | null> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const state = await file.stat();
      if (!state.isFile() || state.nlink !== 1) throw new Error('Dream requires a regular file without aliases');
      return file;
    } catch (error) { await file.close(); throw error; }
  } catch (error) { if (missingDreamFile(error)) return null; throw error; }
}
async function readText(path: string, limit: number): Promise<string | null> {
  const file = await openDreamFile(path);
  if (!file) return null;
  try {
    const size = (await file.stat()).size;
    if (size > limit) throw new Error('Dream file exceeds its supported size');
    const bytes = Buffer.alloc(size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > limit || bytesRead > size) throw new Error('Dream file exceeds its supported size');
    return textDecoder.decode(bytes.subarray(0, bytesRead));
  } finally { await file.close(); }
}

export class DreamFiles {
  readonly #options: DreamFilesOptions;
  readonly #statePath: string;
  readonly #cursorPath: string;
  readonly #lock: string;
  readonly #publishLock: string;
  constructor(options: DreamFilesOptions) {
    this.#options = options;
    this.#statePath = join(options.stateRoot, 'dream-state.json');
    this.#cursorPath = join(options.workspace, 'memory', '.dream_cursor');
    this.#lock = join(options.stateRoot, 'dream.lock');
    this.#publishLock = join(options.stateRoot, 'dream-publication.lock');
  }
  async locked<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    await this.#options.storage(this.#lock);
    return withNamespaceLock(this.#lock, async () => {
      const state = await this.#readState();
      if (state.pending) await this.withPublication(() => this.#recover(state), signal);
      signal.throwIfAborted();
      return fn();
    }, { signal, timeoutMs: Infinity });
  }
  async #readState(): Promise<State> {
    await this.#options.storage(this.#statePath);
    const source = await readText(this.#statePath, stateLimit);
    if (source === null) return { version: 1, revisions: [] };
    const state: unknown = JSON.parse(source);
    if (!object(state) || state.version !== 1 || !Array.isArray(state.revisions) || state.revisions.length > 10) throw new Error('Invalid Dream transaction state');
    const revisions = state.revisions.map(validatedRevision);
    if (state.pending === undefined) return { version: 1, revisions };
    if (!object(state.pending) || !nonNegative(state.pending.cursor)) throw new Error('Invalid pending Dream transaction');
    const revision = state.pending.revision === undefined ? undefined : validatedRevision(state.pending.revision);
    return { version: 1, revisions, pending: { cursor: state.pending.cursor, revision } };
  }
  async #saveState(state: State): Promise<void> {
    await this.#options.storage(this.#statePath);
    const encoded = JSON.stringify(state);
    if (Buffer.byteLength(encoded) > stateLimit) throw new Error('Dream state exceeds its supported size');
    await atomicPrivateWrite(this.#statePath, encoded);
  }
  async cursor(): Promise<number> {
    await this.#options.write(this.#cursorPath);
    if (await canonicalStoragePath(this.#cursorPath) !== this.#cursorPath) throw new Error('Dream cursor path changed');
    const source = (await readText(this.#cursorPath, 128))?.trim() ?? '';
    if (!source) return 0;
    if (!/^\d+$/u.test(source) || !nonNegative(Number(source))) throw new Error('Invalid Dream cursor');
    return Number(source);
  }
  async #workspacePath(path: string): Promise<string> {
    const absolute = join(this.#options.workspace, path);
    await this.#options.write(absolute);
    if (await canonicalStoragePath(absolute) !== absolute) throw new Error('Dream file path is aliased');
    return absolute;
  }
  async read(path: string): Promise<string | null> {
    if (!dreamMemoryPath(path)) throw new Error('Dream file is outside its memory and skill scope');
    return readText(await this.#workspacePath(path), fileLimit);
  }
  async #directory(path: string): Promise<FileHandle> {
    const workspace = this.#options.workspace;
    const segments = relative(workspace, path).split('/').filter(Boolean);
    if (segments.includes('..')) throw new Error('Dream directory is outside its workspace');
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    let directory = await open(workspace, flags), expected = workspace;
    try {
      if (await readlink('/proc/self/fd/' + directory.fd) !== expected) throw new Error('Dream workspace changed');
      for (const name of segments) {
        const child = join('/proc/self/fd/' + directory.fd, name);
        let next: FileHandle;
        try { next = await open(child, flags); }
        catch (error) {
          if (!missingDreamFile(error)) throw error;
          try { await mkdir(child, { mode: 0o700 }); }
          catch (failure) { if (!(failure instanceof Error && 'code' in failure && failure.code === 'EEXIST')) throw failure; }
          next = await open(child, flags);
        }
        await directory.close();
        directory = next;
        expected = join(expected, name);
        if (await readlink('/proc/self/fd/' + directory.fd) !== expected) throw new Error('Dream file directory changed');
      }
      return directory;
    } catch (error) { await directory.close(); throw error; }
  }
  async #publish(path: string, contents: string | null, expected?: string | null): Promise<void> {
    await this.#options.write(path);
    if (await canonicalStoragePath(path) !== path) throw new Error('Dream file path changed');
    const directory = await this.#directory(dirname(path));
    const pinned = '/proc/self/fd/' + directory.fd;
    try {
      const target = join(pinned, basename(path));
      const previous = await readText(target, Math.max(fileLimit, expected ? Buffer.byteLength(expected) : 0));
      if (expected !== undefined && previous !== expected) throw new Error('Dream memory changed during publication');
      if (contents !== null) await atomicPrivateWrite(target, contents);
      else if (previous !== null) { await unlink(target); await fsyncDirectory(pinned); }
    } finally { await directory.close(); }
  }
  async #recover(state: State): Promise<void> {
    if (!state.pending) return;
    const { revision, cursor } = state.pending;
    const currentCursor = await this.cursor();
    if (currentCursor > cursor) throw new Error('Dream cursor moved past its pending transaction');
    if (revision) {
      const paths = new Map<string, string | null>();
      for (const row of revision.changes) {
        const current = await this.read(row.path);
        if (current !== row.before && current !== row.after) throw new Error('Dream recovery would overwrite a newer memory edit');
        paths.set(row.path, current);
      }
      for (const row of revision.changes) {
        if (paths.get(row.path) !== row.after) await this.#publish(await this.#workspacePath(row.path), row.after, row.before);
      }
      state.revisions = [revision, ...state.revisions.filter(existing => existing.id !== revision.id)].slice(0, 10);
    }
    if (cursor > currentCursor) await this.#publish(this.#cursorPath, String(cursor));
    delete state.pending;
    await this.#saveState(state);
  }
  async withPublication<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.#options.storage(this.#publishLock);
    return withNamespaceLock(this.#publishLock, operation, { signal });
  }
  async commit(cursor: number, changes: readonly DreamChange[], operation: DreamRevision['operation'], signal?: AbortSignal): Promise<DreamRevision | undefined> {
    return this.withPublication(async () => {
      const state = await this.#readState(), currentCursor = await this.cursor();
      if (state.pending || cursor < currentCursor) throw new Error('Dream transaction state changed');
      if (!changes.length && cursor === currentCursor) return undefined;
      const contents = { time: new Date().toISOString(), operation, changes };
      const revision = changes.length ? validatedRevision({ id: digest(contents), ...contents }) : undefined;
      for (const row of changes) if (await this.read(row.path) !== row.before) throw new Error('Dream memory changed during the run');
      signal?.throwIfAborted();
      const prepared = { ...state, pending: { cursor, revision } };
      await this.#saveState(prepared);
      await this.#recover(prepared);
      return revision;
    }, signal);
  }
  async revisions(): Promise<readonly DreamRevision[]> { return (await this.#readState()).revisions; }
  async restore(id: string): Promise<DreamRevision | undefined> {
    const revision = (await this.revisions()).find(row => row.id === id);
    if (!revision) return undefined;
    return this.commit(await this.cursor(), revision.changes.map(row => ({ path: row.path, before: row.after, after: row.before })), 'restore');
  }
  async prompt(): Promise<string | null> {
    return readText(await this.#workspacePath('prompts/dream.md'), 128_000);
  }
  async initializePrompt(text: string, signal: AbortSignal): Promise<boolean> {
    return this.withPublication(async () => {
      const path = await this.#workspacePath('prompts/dream.md');
      const current = await readText(path, 128_000);
      if (current !== null) {
        if (current.trim()) return false;
        signal.throwIfAborted();
        try { await this.#publish(path, text + '\n', current); }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'Dream memory changed during publication') throw error;
          return false;
        }
        return true;
      }
      const directory = await this.#directory(dirname(path)), pinned = '/proc/self/fd/' + directory.fd;
      try {
        signal.throwIfAborted();
        // Exclusive creation preserves a simultaneous user-created prompt.
        let file: FileHandle;
        try { file = await open(join(pinned, basename(path)), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
        catch (error) { if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false; throw error; }
        try { await file.writeFile(text + '\n'); await file.sync(); } finally { await file.close(); }
        await directory.sync();
        return true;
      } finally { await directory.close(); }
    }, signal);
  }
}
