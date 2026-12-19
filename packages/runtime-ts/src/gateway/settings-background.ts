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
export async function requireAbsentBackground(config: Configuration): Promise<never> {
  const bytes = await readInstanceBytes(config, ['webui', 'background.png']);
  if (bytes !== undefined) throw new GatewayReadError(501, 'background raster projection requires an unimplemented sanitization owner');
  throw new GatewayReadError(404, 'Background not found');
}
