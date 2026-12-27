import type { ConfigObject } from '../config/decoder.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalStoragePath } from '../session/location.ts';
import { atomicPrivateWrite, withNamespaceLock } from '../session/files.ts';
import { decodeMemoryHistoryRow, memoryJournalLockPath } from './memory-journal.ts';
import type { MemoryHistoryEntry } from './memory-journal.ts';
import { openDreamFile } from './dream-files.ts';

type HistoryOptions = {
  workspace: string; stateRoot: string; authorize: (path: string) => Promise<void>; storage: (path: string) => Promise<void>;
};
type Row = Readonly<{ record: MemoryHistoryEntry; start: number; size: number; hash: string }>;
type Slice = Readonly<{ start: number; size: number; hash: string; offset: number; length: number }>;
const pageLength = 4800;

function parse(data: Buffer): MemoryHistoryEntry | undefined {
  let text: string;
  try { text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(data); }
  catch (error) { if (!(error instanceof TypeError)) throw error; return; }
  return decodeMemoryHistoryRow(text);
}

async function* rows(file: FileHandle, size: number, signal: AbortSignal): AsyncGenerator<Row> {
  let readAt = 0, start = 0, pending = Buffer.alloc(0);
  const row = (data: Buffer): Row | undefined => {
    if (data.length > 1024 * 1024) throw new Error('Dream history record exceeds its supported size');
    const record = parse(data);
    return record ? { record, start, size: data.length, hash: createHash('sha256').update(data).digest('hex') } : undefined;
  };
  while (readAt < size) {
    signal.throwIfAborted();
    const buffer = Buffer.alloc(Math.min(size - readAt, 65536));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, readAt);
    if (!bytesRead) throw new Error('Dream history was truncated during the snapshot');
    readAt += bytesRead;
    pending = Buffer.concat([pending, buffer.subarray(0, bytesRead)]);
    let newline: number;
    while ((newline = pending.indexOf(10)) >= 0) {
      const current = row(pending.subarray(0, newline));
      if (current) yield current;
      pending = pending.subarray(newline + 1);
      start += newline + 1;
    }
    if (pending.length > 1024 * 1024) throw new Error('Dream history record exceeds its supported size');
  }
  if (pending.length) {
    const current = row(pending);
    if (current) yield current;
  }
}

export class DreamHistory {
  readonly #file: FileHandle;
  readonly #pages: readonly Slice[];
  readonly #seen = new Set<number>();
  readonly #issued = new Map<string, number>();
  readonly since: number;
  readonly last: number;
  readonly records: number;
  private constructor(file: FileHandle, pages: Slice[], since: number, last: number, records: number) {
    this.#file = file; this.#pages = pages; this.since = since; this.last = last; this.records = records;
  }
  static async #locked<T>(options: HistoryOptions, operation: (path: string) => Promise<T>, signal: AbortSignal): Promise<T> {
    const path = join(options.workspace, 'memory', 'history.jsonl');
    const lock = memoryJournalLockPath(options.stateRoot, options.workspace);
    await options.storage(lock);
    return withNamespaceLock(lock, async () => {
      await options.authorize(path);
      if (await canonicalStoragePath(path) !== path) throw new Error('Dream history path is aliased');
      return operation(path);
    }, { signal });
  }
  static capture(options: HistoryOptions, since: number, signal: AbortSignal): Promise<DreamHistory | undefined> {
    return this.#locked(options, async path => {
      const file = await openDreamFile(path);
      if (!file) return;
      const pages: Slice[] = [];
      let last = since, records = 0;
      try {
        for await (const row of rows(file, (await file.stat()).size, signal)) {
          if (row.record.cursor <= since) continue;
          records++;
          last = Math.max(last, row.record.cursor);
          const length = Math.max(1, [...row.record.content].length);
          for (let offset = 0; offset < length; offset += pageLength) pages.push({ start: row.start, size: row.size, hash: row.hash, offset, length });
        }
        if (pages.length) return new DreamHistory(file, pages, since, last, records);
      } catch (error) { await file.close(); throw error; }
      await file.close();
    }, signal);
  }
  get pageCount(): number { return this.#pages.length; }
  get complete(): boolean { return this.#seen.size === this.pageCount; }
  async page(index: number, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const loc = this.#pages[index - 1];
    if (!loc) throw new Error('History page is outside this Dream snapshot');
    const bytes = Buffer.alloc(loc.size);
    const { bytesRead } = await this.#file.read(bytes, 0, bytes.length, loc.start);
    if (bytesRead !== loc.size || createHash('sha256').update(bytes).digest('hex') !== loc.hash) throw new Error('Dream history changed after its snapshot');
    const record = parse(bytes)!;
    const content = [...record.content].slice(loc.offset, loc.offset + pageLength).join('');
    signal.throwIfAborted();
    const receipt = `History page ${randomUUID()}`;
    this.#issued.set(receipt, index);
    return `${receipt}\nPage ${index}/${this.pageCount}. Cursor ${record.cursor}, ${record.timestamp.slice(0, 50)}.\n${loc.offset ? '(continued)\n' : ''}${content}`;
  }
  confirm(messages: readonly ConfigObject[]): void {
    for (const message of messages) {
      if (message.role !== 'tool' || typeof message.content !== 'string') continue;
      const receipt = message.content.split('\n', 1)[0], page = this.#issued.get(receipt);
      if (page !== undefined) this.#seen.add(page);
    }
  }
  close(): Promise<void> { return this.#file.close(); }
  static compact(options: HistoryOptions, through: number, signal: AbortSignal): Promise<void> {
    return this.#locked(options, async path => {
      const file = await openDreamFile(path);
      if (!file) return;
      try {
        const size = (await file.stat()).size, recent: number[] = [];
        let firstPending = size, records = 0;
        for await (const row of rows(file, size, signal)) {
          records++;
          recent.push(row.start);
          if (recent.length > 1000) recent.shift();
          if (row.record.cursor > through && row.start < firstPending) firstPending = row.start;
        }
        const start = Math.min(recent[0] ?? 0, firstPending);
        if (records <= 1000 || !start || size - start > 64 * 1024 * 1024) return;
        const kept = Buffer.alloc(size - start);
        let offset = 0;
        while (offset < kept.length) {
          signal.throwIfAborted();
          const { bytesRead } = await file.read(kept, offset, kept.length - offset, start + offset);
          if (!bytesRead) throw new Error('Dream history changed during compaction');
          offset += bytesRead;
        }
        await options.authorize(path);
        await atomicPrivateWrite(path, kept);
      } finally { await file.close(); }
    }, signal);
  }
}
