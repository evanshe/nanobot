import { constants } from 'node:fs';
import { mkdir, open, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicPrivateWrite, fsyncDirectory } from '../session/files.ts';
import type { Configuration, ConfigObject } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
import { readInstanceBytes } from './settings-local-json.ts';
/** Read instance preference only; decoding invalid legacy values cannot grant file/network authority. */
export async function settingsBackgroundStyle(config: Configuration): Promise<ConfigObject> {
  const bytes = await readInstanceBytes(config, ['webui', 'background-style']); let value: unknown;
  if (bytes) { try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), (key: string, value: unknown, context?: { source?: string }) => typeof value === 'number' && (key === 'blur' || key === 'veil') && !/^-?[0-9]+$/.test(context?.source ?? '') ? null : value); } catch { /* Python defaults invalid legacy style content. */ } }
  const valid = (value: unknown, maximum: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maximum;
  return { blur: object(value) && valid(value.blur, 20) ? value.blur : 5, veil: object(value) && valid(value.veil, 100) ? value.veil : 88 };
}
async function withBackgroundDirectory(config: Configuration, create: boolean, operation: (directory: string) => Promise<void>): Promise<void> {
  if (process.platform !== 'linux') throw new GatewayReadError(501, 'background preference persistence requires a supported instance directory owner');
  const directory = join(config.runtimeDataDir, 'webui'); if (create) { try { await mkdir(directory, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; } }
  let file; try { file = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) { if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return; if (['ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new GatewayReadError(501, 'background preference directory is not owned'); throw error; }
  try {
    const expected = join(await realpath(config.runtimeDataDir), 'webui'); if (await realpath(`/proc/self/fd/${file.fd}`) !== expected) throw new GatewayReadError(501, 'background preference directory is not owned');
    await operation(`/proc/self/fd/${file.fd}`);
    if (await realpath(`/proc/self/fd/${file.fd}`) !== expected) throw new GatewayReadError(500, 'background preference directory changed during persistence');
  } finally { await file.close(); }
}
export async function saveSettingsBackgroundStyle(config: Configuration, payload: ConfigObject): Promise<ConfigObject> {
  const { blur, veil } = payload, valid = (value: unknown, maximum: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maximum;
  if (Object.keys(payload).some(key => key !== 'blur' && key !== 'veil') || !valid(blur, 20) || !valid(veil, 100)) throw new GatewayReadError(400, 'Invalid background style');
  await withBackgroundDirectory(config, true, directory => atomicPrivateWrite(join(directory, 'background-style'), JSON.stringify({ blur, veil })));
  return { ok: true };
}
export async function saveSettingsBackgroundPNG(config: Configuration, data: Buffer): Promise<void> {
  await withBackgroundDirectory(config, true, directory => atomicPrivateWrite(join(directory, 'background.png'), data));
}
export async function deleteSettingsBackgroundPNG(config: Configuration): Promise<void> {
  await withBackgroundDirectory(config, false, async directory => { try { await unlink(join(directory, 'background.png')); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } await fsyncDirectory(directory); });
}
