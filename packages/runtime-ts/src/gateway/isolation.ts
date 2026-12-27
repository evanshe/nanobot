import { lstat, opendir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { canonicalStoragePath, storagePathContains } from '../session/location.ts';
export type GatewayRoots = Readonly<{ configRoot: string; stateRoot: string; workspaceRoot: string }>;
export type GatewayIsolation = Readonly<{ source: GatewayRoots; target: GatewayRoots; packaged?: boolean }>;
export class GatewayIsolationError extends Error {}
const contains = storagePathContains;
const overlaps = (a: string, b: string): boolean => contains(a, b) || contains(b, a);
async function roots(value: GatewayRoots): Promise<GatewayRoots> {
  for (const name of ['configRoot', 'stateRoot', 'workspaceRoot'] as const) { const path = value[name]; if (typeof path !== 'string' || !path || path.includes('\0') || !isAbsolute(path)) throw new GatewayIsolationError('gateway roots must be explicit absolute paths'); }
  return Object.freeze({ configRoot: await canonicalStoragePath(value.configRoot), stateRoot: await canonicalStoragePath(value.stateRoot), workspaceRoot: await canonicalStoragePath(value.workspaceRoot) });
}
/** Read-only opt-in preflight. This is not a profile handoff, cross-process lock or OS sandbox. */
export async function validateGatewayIsolation(source: GatewayRoots, target: GatewayRoots, options: { maximumEntries?: number; packaged?: boolean } = {}): Promise<GatewayIsolation> {
  if (process.platform !== 'linux' && !(options.packaged && ['darwin', 'win32'].includes(process.platform))) {
    throw new GatewayIsolationError('non-Linux isolation requires a verified packaged pilot');
  }
  const maximum = options.maximumEntries ?? 10000; if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 100000) throw new GatewayIsolationError('invalid isolation audit capacity');
  const original = await roots(source), candidate = await roots(target), sourcePaths = Object.values(original), targetPaths = Object.values(candidate);
  if (sourcePaths.some(source => targetPaths.some(target => overlaps(source, target)))) throw new GatewayIsolationError('source and target writable roots overlap');
  if (contains(candidate.workspaceRoot, candidate.stateRoot)) throw new GatewayIsolationError('session state must be outside the agent workspace');
  const protectedAliases = new Set(sourcePaths), sourceNodes = new Set<string>();
  async function audit(initial: readonly string[], isTarget: boolean): Promise<void> {
    const pending = [...initial], visited = new Set<string>(); let count = 0;
    while (pending.length) {
      const raw = pending.pop()!, path = await canonicalStoragePath(raw);
      if (isTarget && (!targetPaths.some(root => contains(root, path)) || [...protectedAliases].some(source => overlaps(source, path)))) throw new GatewayIsolationError('target alias escapes isolation');
      if (visited.has(path)) continue; visited.add(path); if (++count > maximum) throw new GatewayIsolationError('isolation audit capacity exceeded');
      let info; try { info = await lstat(path, { bigint: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      if (info.isDirectory() || info.isFile()) { if (options.packaged && info.ino === 0n) throw new GatewayIsolationError('root or file has no stable storage identity'); const identity = `${info.dev}:${info.ino}`; if (isTarget && sourceNodes.has(identity)) throw new GatewayIsolationError('target path aliases source data'); if (!isTarget) sourceNodes.add(identity); if (isTarget && info.isFile() && info.nlink > 1n) throw new GatewayIsolationError('target file has shared external identity'); }
      if (info.isDirectory()) {
        for await (const entry of await opendir(path)) {
          if (entry.isSymbolicLink()) { const alias = await canonicalStoragePath(join(path, entry.name)); if (!isTarget) protectedAliases.add(alias); pending.push(alias); }
          else pending.push(join(path, entry.name));
          if (pending.length + count > maximum) throw new GatewayIsolationError('isolation audit capacity exceeded');
        }
      } else if (!info.isFile() && isTarget) throw new GatewayIsolationError('special files are not allowed in development roots');
    }
  }
  await audit(sourcePaths, false);
  if ([...protectedAliases].some(source => targetPaths.some(target => overlaps(source, target)))) throw new GatewayIsolationError('source alias overlaps target writable roots');
  await audit(targetPaths, true);
  return Object.freeze({ source: original, target: candidate, ...(options.packaged ? { packaged: true } : {}) });
}
