import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Configuration, ConfigObject } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
import { openedStoragePath } from '../session/files.ts';
import { canonicalStoragePath, matchesOpenedStoragePath } from '../session/location.ts';
const unsupported = () => new GatewayReadError(501, 'saved integration state requires an unimplemented projection');
/** Instance-owned JSON: no writes, followed links, blocking special files or unbounded reads. */
export async function readScopedLocalBytes(rootPath: string, parts: readonly string[], maximumBytes = 1024 * 1024): Promise<Buffer | undefined> {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > 128 * 1024 * 1024) throw new RangeError('invalid instance read budget');
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || /[/\\]/.test(part))) throw new TypeError('literal instance-relative JSON path required');
  let root; try { root = await lstat(rootPath); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; } if (!root.isDirectory() || root.isSymbolicLink()) throw unsupported();
  let directory = rootPath;
  for (const part of parts.slice(0, -1)) {
    directory = join(directory, part); let info; try { info = await lstat(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    if (!info.isDirectory() || info.isSymbolicLink()) throw unsupported();
  }
  const path = join(rootPath, ...parts);
  const canonicalRoot = await canonicalStoragePath(rootPath);
  const expected = join(canonicalRoot, ...parts);
  if (await canonicalStoragePath(path) !== expected) throw unsupported();
  let file; try { file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw unsupported(); throw error; }
  try {
    if (!matchesOpenedStoragePath(expected, await openedStoragePath(file.fd))) throw unsupported();
    const info = await file.stat(); if (!info.isFile() || info.nlink > 1 || info.size > maximumBytes) throw unsupported();
    const bytes = Buffer.alloc(info.size + 1); let size = 0; while (size < bytes.length) { const read = await file.read(bytes, size, bytes.length - size, size); if (!read.bytesRead) break; size += read.bytesRead; } if (size > info.size) throw unsupported();
    return bytes.subarray(0, size);
  } finally { await file.close(); }
}

export function readInstanceBytes(config: Configuration, parts: readonly string[], maximumBytes = 1024 * 1024): Promise<Buffer | undefined> { return readScopedLocalBytes(config.runtimeDataDir, parts, maximumBytes); }

export async function readInstanceJson(config: Configuration, parts: readonly string[]): Promise<ConfigObject | undefined> {
  const bytes = await readInstanceBytes(config, parts); if (bytes === undefined) return undefined;
  let raw: unknown; try { raw = JSON.parse(bytes.toString()); } catch { throw unsupported(); } if (!object(raw)) throw unsupported(); return raw;
}
