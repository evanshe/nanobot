import { isDeepStrictEqual } from 'node:util';
import { Configuration } from '../config/index.ts';
import type { ConfigData } from '../config/index.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { transcriptionProvider } from '../audio/transcription.ts';
import { GatewayReadError } from './reads.ts';
function scalar(value: Json | undefined): string | undefined { return value === null ? '' : typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined; }
function integer(value: string, field: string, maximum: number): number {
  const raw = [...stripPythonWhitespace(value)].map(char => { if (!/\p{Nd}/u.test(char)) return char; const point = char.codePointAt(0)!; let first = point; while (first > 0 && /\p{Nd}/u.test(String.fromCodePoint(first - 1))) first--; return String((point - first) % 10); }).join('');
  if (!/^[+-]?\d(?:_?\d)*$/.test(raw)) throw new GatewayReadError(400, `${field} must be an integer`); const number = Number(raw.replaceAll('_', '')); if (number < 1 || number > maximum) throw new GatewayReadError(400, `${field} must be between 1 and ${maximum}`); return number;
}
/** Live transcription settings use the same config FIFO as model/settings owners. */
export function updateTranscriptionSettings(current: Configuration, payload: ConfigObject): { next: Configuration; changed: boolean } {
  const aliases = { max_duration_sec: 'maxDurationSec', max_upload_mb: 'maxUploadMb' }, accepted = new Set(['enabled', 'provider', 'model', 'language', ...Object.keys(aliases), ...Object.values(aliases)]); for (const key of Object.keys(payload)) if (!accepted.has(key)) throw new GatewayReadError(400, `Unknown transcription setting: ${key}`);
  const audio = { ...current.data.transcription }, get = (key: string) => scalar(payload[key]), enabled = get('enabled'), provider = get('provider'), model = get('model'), language = get('language');
  if (enabled !== undefined) { const raw = stripPythonWhitespace(enabled).toLowerCase(); if (!['true', 'false', 'yes', 'no', '1', '0'].includes(raw)) throw new GatewayReadError(400, 'enabled must be boolean'); audio.enabled = ['true', 'yes', '1'].includes(raw); }
  if (provider !== undefined) { const selected = transcriptionProvider(provider); if (!selected) throw new GatewayReadError(400, 'unknown transcription provider'); audio.provider = selected.name; }
  if (model !== undefined) { audio.model = stripPythonWhitespace(model) || null; if (audio.model && [...audio.model].length > 200) throw new GatewayReadError(400, 'transcription model is too long'); }
  if (language !== undefined) { audio.language = stripPythonWhitespace(language).toLowerCase() || null; if (audio.language && !/^[a-z]{2,3}$/.test(audio.language)) throw new GatewayReadError(400, 'transcription language must be 2-3 lowercase letters'); }
  for (const [snake, camel] of Object.entries(aliases) as [keyof typeof aliases, 'maxDurationSec' | 'maxUploadMb'][]) { const value = get(snake) ?? get(camel); if (value !== undefined) audio[camel] = integer(value, snake, snake === 'max_duration_sec' ? 600 : 100); }
  if (isDeepStrictEqual(audio, { ...current.data.transcription })) return { next: current, changed: false };
  const raw = JSON.parse(JSON.stringify(current.data)) as ConfigData; raw.transcription = audio; return { next: new Configuration(raw, current.sourcePath, current.userHome, current.oauthSettings), changed: true };
}
