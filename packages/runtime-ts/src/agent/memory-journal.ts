import { constants } from 'node:fs';
import { lstat, mkdir, open, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import type { ConfigObject } from '../config/decoder.ts';
import { object } from '../config/decoder.ts';
import { normalizeMemoryHistoryEntry, prepareRawMemoryArchive } from './memory-text.ts';
export { normalizeMemoryHistoryEntry } from './memory-text.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { canonicalStoragePath } from '../session/location.ts';
import { atomicPrivateWrite, withNamespaceLock } from '../session/files.ts';
import { isPathWithin, WorkspaceBoundaryError } from '../security/paths.ts';
export type MemoryHistoryEntry = Readonly<{ cursor: number; timestamp: string; content: string; session_key?: string }>;
const missing = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'ENOENT';
const validCursor = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
async function regularLeaf(path: string): Promise<void> { try { const info = await lstat(path); if (!info.isFile() || info.nlink !== 1) throw new WorkspaceBoundaryError('memory journal files must be regular runtime files without aliases'); } catch (error) { if (!missing(error)) throw error; } }
async function readOpened(path: string): Promise<FileHandle | null> {
  try { const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); try { const info = await file.stat(); if (!info.isFile() || info.nlink !== 1) throw new WorkspaceBoundaryError('memory journal file is not a regular file without aliases'); return file; } catch (error) { await file.close(); throw error; } } catch (error) { if (missing(error)) return null; throw error; }
}
/** Retain the numeric lexeme: Python rejects JSON float cursors such as 1.0. */
function parseMemoryRow(text: string): { row: ConfigObject; cursorSource: string | undefined } | null {
  const sources = new WeakMap<object, string>();
  const row: unknown = JSON.parse(text, function(this: object, key: string, value: unknown, context?: { source?: string }) { if (key === 'cursor' && context?.source) sources.set(this, context.source); return value; });
  return object(row) ? { row, cursorSource: sources.get(row) } : null;
}
function memoryCursor(source: string | undefined): number | null {
  if (!source || !/^-?\d+$/.test(source)) return null;
  if (source === '-0') return 0; if (source.startsWith('-')) return null;
  if (source.length > 16 || BigInt(source) > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('memory journal history cursor exceeds the supported safe range');
  return Number(source);
}
function decimalDigits(value: string): string {
  return [...value].map(char => { if (!/\p{Nd}/u.test(char)) return char; const point = char.codePointAt(0)!; let start = point; while (start > 0 && /\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--; return String((point - start) % 10); }).join('');
}
export function memoryJournalLockPath(state: string, workspace: string): string {
  return join(state, '.memory-journal-' + createHash('sha256').update(workspace).digest('hex') + '.lock');
}
export function decodeMemoryHistoryRow(text: string): MemoryHistoryEntry | undefined {
  let decoded: ReturnType<typeof parseMemoryRow>;
  try { decoded = parseMemoryRow(text); } catch (error) { if (!(error instanceof SyntaxError)) throw error; return; }
  if (!decoded) return;
  const { row, cursorSource } = decoded, cursor = memoryCursor(cursorSource);
  if (cursor === null || typeof row.timestamp !== 'string' || typeof row.content !== 'string' ||
      row.session_key !== undefined && row.session_key !== null && typeof row.session_key !== 'string') return;
  return { cursor, timestamp: row.timestamp, content: row.content, ...(typeof row.session_key === 'string' ? { session_key: row.session_key } : {}) };
}
/** Runtime-only journal. No Dream cursor, Git engine, model, tool or profile migration owner. */
export class MemoryJournal {
  readonly #workspace: string; readonly #allowedRoot: string; readonly #state: string; readonly #clock: () => Date;
  readonly #operations = new Set<Promise<number>>(); readonly #controller = new AbortController(); #closed = false;
  private constructor(workspace: string, allowedRoot: string, state: string, clock: () => Date) { this.#workspace = workspace; this.#allowedRoot = allowedRoot; this.#state = state; this.#clock = clock; }
  static async open(workspace: string, options: { allowedRoot: string; stateDirectory: string; clock?: () => Date }): Promise<MemoryJournal> {
    if ([workspace, options.allowedRoot, options.stateDirectory].some(path => !isAbsolute(path) || path.includes('\0'))) throw new WorkspaceBoundaryError('explicit absolute memory journal roots are required');
    const [project, root, state] = await Promise.all([canonicalStoragePath(workspace), canonicalStoragePath(options.allowedRoot), canonicalStoragePath(options.stateDirectory)]);
    if (!await isPathWithin(project, root) || await isPathWithin(state, root)) throw new WorkspaceBoundaryError('memory journal workspace/state roots are outside their approved boundary');
    for (const path of [project, root, state]) if (!(await stat(path)).isDirectory()) throw new WorkspaceBoundaryError('memory journal roots must be existing directories');
    return new MemoryJournal(project, root, state, options.clock ?? (() => new Date()));
  }
  async #paths(): Promise<{ history: string; cursor: string }> {
    const current = await canonicalStoragePath(this.#workspace); if (current !== this.#workspace || !await isPathWithin(current, this.#allowedRoot)) throw new WorkspaceBoundaryError('memory journal project changed its approved path');
    const directory = join(current, 'memory');
    try { const info = await lstat(directory); if (!info.isDirectory() || info.isSymbolicLink()) throw new WorkspaceBoundaryError('memory journal directory must be a real directory'); } catch (error) { if (!missing(error)) throw error; await mkdir(directory, { mode: 0o700 }); }
    const history = join(directory, 'history.jsonl'), cursor = join(directory, '.cursor'); await Promise.all([regularLeaf(history), regularLeaf(cursor)]);
    // Legacy import also advances Dream's cursor; it belongs to the later existing-profile migration owner.
    try { await lstat(join(directory, 'HISTORY.md')); const info = await stat(history).catch(error => { if (!missing(error)) throw error; return null; }); if (!info?.size) throw new Error('legacy memory journal import is not implemented'); } catch (error) { if (!missing(error)) throw error; }
    return { history, cursor };
  }
  /** Validate an ordinary archive before a destructive command; never append a journal record. */
  prepareWrite(callerSignal?: AbortSignal): Promise<void> {
    if (this.#closed) throw new Error('memory journal is closed');
    const signal = callerSignal ? AbortSignal.any([callerSignal, this.#controller.signal]) : this.#controller.signal; signal.throwIfAborted();
    const task = this.#append([], undefined, signal); this.#operations.add(task); void task.finally(() => this.#operations.delete(task)).catch(() => {}); return task.then(() => {});
  }
  append(entry: string, options: { sessionKey?: string; maxChars?: number; signal?: AbortSignal } = {}): Promise<number> {
    if (this.#closed) throw new Error('memory journal is closed'); if (options.sessionKey !== undefined && (typeof options.sessionKey !== 'string' || options.sessionKey.length > 4096)) throw new TypeError('invalid memory journal session key');
    if (options.maxChars !== undefined && (!Number.isSafeInteger(options.maxChars) || options.maxChars < 1 || options.maxChars > 64000)) throw new RangeError('memory journal entry limit must be within 1..64000');
    const signal = options.signal ? AbortSignal.any([options.signal, this.#controller.signal]) : this.#controller.signal, content = normalizeMemoryHistoryEntry(entry, options.maxChars); signal.throwIfAborted(); if (/[\uD800-\uDFFF]/u.test(content) || options.sessionKey !== undefined && /[\uD800-\uDFFF]/u.test(options.sessionKey)) throw new TypeError('memory journal text must contain well-formed Unicode');
    const task = this.#append([content], options.sessionKey, signal); this.#operations.add(task); void task.finally(() => this.#operations.delete(task)).catch(() => {}); return task;
  }
  rawArchive(messages: readonly ConfigObject[], options: { sessionKey?: string; maxChars?: number; signal?: AbortSignal } = {}): Promise<string> {
    if (this.#closed) throw new Error('memory journal is closed'); if (options.sessionKey !== undefined && (typeof options.sessionKey !== 'string' || options.sessionKey.length > 4096 || /[\uD800-\uDFFF]/u.test(options.sessionKey))) throw new TypeError('invalid memory journal session key');
    if (options.maxChars !== undefined && (!Number.isSafeInteger(options.maxChars) || options.maxChars < 1 || options.maxChars > 64000)) throw new RangeError('raw archive limit must be within 1..64000');
    const prepared = prepareRawMemoryArchive(messages, options.maxChars), signal = options.signal ? AbortSignal.any([options.signal, this.#controller.signal]) : this.#controller.signal; signal.throwIfAborted();
    if (prepared.records.some(content => /[\uD800-\uDFFF]/u.test(content))) throw new TypeError('memory journal text must contain well-formed Unicode');
    const task = this.#append(prepared.records, options.sessionKey, signal); this.#operations.add(task); void task.finally(() => this.#operations.delete(task)).catch(() => {}); return task.then(() => prepared.checkpoint);
  }
  async #append(contents: readonly string[], sessionKey: string | undefined, signal: AbortSignal): Promise<number> {
    if (await canonicalStoragePath(this.#state) !== this.#state) throw new WorkspaceBoundaryError('memory journal state directory changed its approved path');
    const lock = memoryJournalLockPath(this.#state, this.#workspace); await regularLeaf(lock);
    return withNamespaceLock(lock, async () => {
      signal.throwIfAborted(); const paths = await this.#paths(); let counter: number | null = null; const counterFile = await readOpened(paths.cursor);
      if (counterFile) try { const info = await counterFile.stat(); if (info.size > 512) throw new Error('memory journal cursor is too large'); let text = ''; try { text = decimalDigits(stripPythonWhitespace(new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(await counterFile.readFile()))); } catch (error) { if (!(error instanceof TypeError)) throw error; } if (/^[+-]?\d(?:_?\d)*$/.test(text)) { const parsed = BigInt(text.replaceAll('_', '')); if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('memory journal cursor exceeds the supported safe range'); if (parsed >= 0n) counter = Number(parsed); } } finally { await counterFile.close(); }
      let last: number | null = null, maximum = 0, separator = ''; const history = await readOpened(paths.history);
      if (history) try {
        const info = await history.stat(), tail = Buffer.alloc(Math.min(info.size, 4096)); await history.read(tail, 0, tail.length, info.size - tail.length);
        if (info.size && tail.at(-1) !== 10) separator = '\n';
        try { const lines = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(tail).split('\n').filter(line => stripPythonWhitespace(line)); last = memoryCursor(parseMemoryRow(lines.at(-1) ?? 'null')?.cursorSource); } catch (error) { if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error; }
        if (last === null) {
          let pending = Buffer.alloc(0), position = 0;
          const inspect = (bytes: Buffer) => { const line = stripPythonWhitespace(new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)); if (!line) return; let parsed: ReturnType<typeof parseMemoryRow>; try { parsed = parseMemoryRow(line); } catch (error) { if (!(error instanceof SyntaxError)) throw error; return; } if (!parsed) return; const { row, cursorSource } = parsed; if (typeof row.timestamp !== 'string' || typeof row.content !== 'string' || row.session_key !== undefined && row.session_key !== null && typeof row.session_key !== 'string') return; const cursor = memoryCursor(cursorSource); if (cursor !== null) maximum = Math.max(maximum, cursor); };

          while (true) { signal.throwIfAborted(); const buffer = Buffer.allocUnsafe(65536), { bytesRead } = await history.read(buffer, 0, buffer.length, position); if (!bytesRead) break; position += bytesRead; pending = Buffer.concat([pending, buffer.subarray(0, bytesRead)]); let newline: number; while ((newline = pending.indexOf(10)) >= 0) { if (newline > 1024 * 1024) throw new Error('memory journal record exceeds the supported scan bound'); inspect(pending.subarray(0, newline)); pending = pending.subarray(newline + 1); } if (pending.length > 1024 * 1024) throw new Error('memory journal record exceeds the supported scan bound'); } if (pending.length) inspect(pending);
        }
      } finally { await history.close(); }
      const first = Math.max(counter ?? 0, last ?? maximum) + 1, cursor = first + contents.length - 1; if (!validCursor(first) || !validCursor(cursor)) throw new RangeError('memory journal cursor capacity exceeded'); signal.throwIfAborted(); if (!contents.length) return first;
      // Admission starts here: journal append/sync and cursor replacement drain together before cancellation returns.
      const file = await open(paths.history, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try { const info = await file.stat(); if (!info.isFile() || info.nlink !== 1) throw new WorkspaceBoundaryError('memory journal append target is not a regular file without aliases'); for (const [index, content] of contents.entries()) { const date = this.#clock(), pad = (value: number) => String(value).padStart(2, '0'), timestamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`, record: MemoryHistoryEntry = { cursor: first + index, timestamp, content, ...(sessionKey ? { session_key: sessionKey } : {}) }; await file.writeFile((index === 0 ? separator : '') + JSON.stringify(record) + '\n'); } await file.sync(); } finally { await file.close(); }
      await atomicPrivateWrite(paths.cursor, String(cursor)); signal.throwIfAborted(); return cursor;
    }, { signal });
  }
  async close(): Promise<void> { this.#closed = true; this.#controller.abort(new Error('memory journal is closing')); await Promise.allSettled([...this.#operations]); }
}
