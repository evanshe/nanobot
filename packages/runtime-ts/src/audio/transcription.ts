import { randomBytes } from 'node:crypto';
import { resolveEnvRefs } from '../config/index.ts';
import type { Configuration } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import contract from './transcription-contract.json' with { type: 'json' };
export type EffectiveTranscription = Readonly<{ enabled: boolean; provider: string; model: string; language: string | null; apiKey: string; apiBase: string; maxDurationSec: number; maxUploadMb: number }>;
export type TranscriptionAudio = Readonly<{ bytes: Buffer; filename: string; mime: string; format: string; stepfunFormat: string }>;
export class TranscriptionIngressError extends Error { readonly detail: string; readonly extra: ConfigObject; constructor(detail: string, extra: ConfigObject = {}) { super(detail); this.detail = detail; this.extra = extra; } }
export function transcriptionProvider(raw: unknown) { const name = typeof raw === 'string' ? stripPythonWhitespace(raw).toLowerCase() : ''; return contract.providers.find(spec => spec.name === name || spec.aliases.some(alias => alias === name)); }
export function effectiveTranscription(config: Configuration, environment: Readonly<Record<string, string | undefined>> = {}): EffectiveTranscription {
  const audio = config.data.transcription, provider = transcriptionProvider(audio.provider) ?? transcriptionProvider(config.data.channels.transcriptionProvider) ?? contract.providers.find(spec => spec.name === 'groq')!, connection = config.data.providers[provider.config_key];
  const resolved = (value: unknown): string => typeof value === 'string' ? String(resolveEnvRefs(value, { ...environment })) : '';
  const apiKey = resolved(object(connection) ? connection.apiKey : '') || provider.env_keys.map(key => environment[key] ?? '').find(Boolean) || '', apiBase = resolved(object(connection) ? connection.apiBase : '') || provider.default_api_base;
  return Object.freeze({ enabled: audio.enabled, provider: provider.name, model: stripPythonWhitespace(audio.model || provider.default_model), language: audio.language || config.data.channels.transcriptionLanguage, apiKey, apiBase, maxDurationSec: audio.maxDurationSec, maxUploadMb: audio.maxUploadMb });
}
/** Decode only the current request; audio is never copied into session/history or an instance asset. */
export function decodeTranscriptionAudio(raw: unknown, config: EffectiveTranscription, durationMs: unknown): TranscriptionAudio {
  if (typeof raw !== 'string' || !raw) throw new TranscriptionIngressError('missing_audio');
  if (!config.enabled) throw new TranscriptionIngressError('disabled');
  if (!config.apiKey) throw new TranscriptionIngressError('not_configured', { provider: config.provider });
  if (typeof durationMs === 'number' && durationMs > config.maxDurationSec * 1000 + 1000) throw new TranscriptionIngressError('duration');
  const comma = raw.indexOf(','), header = comma < 0 ? raw : raw.slice(0, comma), mime = header.startsWith('data:') && header.includes(';base64') ? header.slice(5).split(';', 1)[0].trim().toLowerCase() : '', spec = Object.entries(contract.mimes).find(([type]) => type === mime)?.[1];
  if (!spec) throw new TranscriptionIngressError('mime');
  const body = comma < 0 ? '' : raw.slice(comma + 1); if (!header.toLowerCase().endsWith(';base64') || !/^[A-Za-z0-9+/]*={0,2}$/.test(body) || body.replace(/=+$/, '').length % 4 === 1) throw new TranscriptionIngressError('decode');
  const unpadded = body.replace(/=+$/, ''); if (body.length - unpadded.length !== (4 - unpadded.length % 4) % 4) throw new TranscriptionIngressError('decode');
  const maximum = Math.max(1, config.maxUploadMb ? config.maxUploadMb * 1024 * 1024 : 25 * 1024 * 1024); if (Math.floor(unpadded.length * 3 / 4) > maximum) throw new TranscriptionIngressError('size');
  const bytes = Buffer.from(body, 'base64'); if (!bytes.length) throw new TranscriptionIngressError('decode'); if (bytes.length > maximum) throw new TranscriptionIngressError('size');
  return { bytes, filename: randomBytes(6).toString('hex') + spec.extension, mime: spec.request_mime, format: spec.format, stepfunFormat: spec.stepfun_format };
}
