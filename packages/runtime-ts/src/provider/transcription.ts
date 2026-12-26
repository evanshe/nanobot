import { setTimeout as delay } from 'node:timers/promises';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { EffectiveTranscription, TranscriptionAudio } from '../audio/transcription.ts';
import { TranscriptionIngressError } from '../audio/transcription.ts';
import contract from '../audio/transcription-contract.json' with { type: 'json' };
const retryable = new Set([408, 429, 500, 502, 503, 504]), backoff = [1000, 2000, 4000];
function endpoint(config: EffectiveTranscription, environment: Readonly<Record<string, string | undefined>>, approved: readonly string[]) {
  const spec = contract.providers.find(item => item.name === config.provider)!;
  const suffix = spec.protocol === 'chat' ? 'chat/completions' : spec.protocol === 'sse' ? 'audio/asr/sse' : spec.protocol === 'poll' ? 'transcript' : 'audio/transcriptions', base = (config.apiBase || environment[spec.base_env] || '').replace(/\/+$/, ''), raw = base ? base.endsWith(suffix) && spec.protocol !== 'poll' ? base : base + '/' + suffix : spec.default_url;
  const authorize = (raw: string) => {
    let value: URL; try { value = new URL(raw); } catch { throw new TranscriptionIngressError('unavailable'); }
    if (value.username || value.password || value.search || value.hash || !approved.some(rawBase => { const allowed = new URL(rawBase), path = allowed.pathname.replace(/\/+$/, ''); return value.origin === allowed.origin && (value.pathname === path || value.pathname.startsWith(path + '/')); })) throw new TranscriptionIngressError('unavailable');
    return value.href;
  };
  return { spec, url: authorize(raw), authorize };
}
async function bodyBytes(response: Response, signal: AbortSignal): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0); const reader = response.body.getReader(), parts: Buffer[] = []; let size = 0;
  try { while (true) { signal.throwIfAborted(); const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > 4 * 1024 * 1024) throw new Error('transcription response exceeds its limit'); parts.push(Buffer.from(part.value)); } return Buffer.concat(parts); }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
/** Each attempt rebuilds its multipart body; no hidden transport retries or redirects. */
async function jsonRequest(url: string, build: () => RequestInit, signal: AbortSignal, timeout = 60000): Promise<ConfigObject | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    signal.throwIfAborted(); let response: Response;
    try { response = await fetch(url, { ...build(), redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) }); }
    catch { signal.throwIfAborted(); if (attempt === 3) return null; await delay(backoff[attempt], undefined, { signal }); continue; }
    let bytes: Buffer; try { bytes = await bodyBytes(response, signal); } catch { signal.throwIfAborted(); if (attempt === 3) return null; await delay(backoff[attempt], undefined, { signal }); continue; }
    if (!response.ok) { if (retryable.has(response.status) && attempt < 3) { await delay(backoff[attempt], undefined, { signal }); continue; } return null; }
    try { const value: unknown = JSON.parse(bytes.toString()); return object(value) ? value : null; } catch { return null; }
  }
  return null;
}
async function stepfun(url: string, config: EffectiveTranscription, audio: TranscriptionAudio, signal: AbortSignal): Promise<string> {
  const request = { audio: { data: audio.bytes.toString('base64'), input: { transcription: { model: config.model, enable_itn: true, ...(config.language ? { language: config.language } : {}) }, format: { type: audio.stepfunFormat } } } };
  for (let attempt = 0; attempt < 4; attempt++) {
    signal.throwIfAborted(); let response: Response | undefined;
    try {
      response = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(request), redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]) });
      if (!response.ok) { if (!retryable.has(response.status) || attempt === 3) return ''; }
      else if (response.body) {
        const decoder = new TextDecoder(), reader = response.body.getReader(); let pending = '', size = 0;
        const line = (raw: string): string | null => { if (!raw.startsWith('data:')) return null; let value: unknown; try { value = JSON.parse(raw.slice(5).trim()); } catch { return null; } if (!object(value)) return null; return value.type === 'error' ? '' : value.type === 'transcript.text.done' ? typeof value.text === 'string' ? value.text : '' : null; };
        try {
          while (true) { signal.throwIfAborted(); const part = await reader.read(); if (part.done) { const text = line(pending + decoder.decode()); if (text !== null) return text; break; } size += part.value.length; if (size > 4 * 1024 * 1024) return ''; pending += decoder.decode(part.value, { stream: true }); let newline: number; while ((newline = pending.indexOf('\n')) >= 0) { const text = line(pending.slice(0, newline).replace(/\r$/, '')); pending = pending.slice(newline + 1); if (text !== null) return text; } }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      }
    } catch { signal.throwIfAborted(); }
    finally { await response?.body?.cancel().catch(() => {}); }
    if (attempt < 3) await delay(backoff[attempt], undefined, { signal });
  }
  return '';
}
export async function transcribeWithProvider(config: EffectiveTranscription, audio: TranscriptionAudio, options: { approvedBases: readonly string[]; environment?: Readonly<Record<string, string | undefined>>; signal: AbortSignal }): Promise<string> {
  const { signal } = options, { spec, url, authorize } = endpoint(config, options.environment ?? {}, options.approvedBases), authorization = { Authorization: 'Bearer ' + config.apiKey };
  if (spec.protocol === 'sse') return stepfun(url, config, audio, signal);
  if (spec.protocol === 'poll') {
    const headers = { Authorization: config.apiKey }, upload = await jsonRequest(authorize(url.replace(/\/transcript$/, '/upload')), () => ({ method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(audio.bytes) }), signal); if (typeof upload?.upload_url !== 'string' || !upload.upload_url) return '';
    const speech = config.model.split(',').map(value => value.trim()).filter(Boolean), request = { audio_url: upload.upload_url, ...(speech.length ? { speech_models: speech } : {}), ...(config.language ? { language_code: config.language } : {}) }, transcript = await jsonRequest(url, () => ({ method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(request) }), signal, 30000);
    if (typeof transcript?.id !== 'string' || !transcript.id || transcript.id === '.' || transcript.id === '..') return '';
    const poll = authorize(url.replace(/\/+$/, '') + '/' + encodeURIComponent(transcript.id));
    for (let attempt = 0; attempt < 60; attempt++) { const value = await jsonRequest(poll, () => ({ headers }), signal, 30000); if (!value) return ''; const status = String(value.status || '').toLowerCase(); if (status === 'completed') return typeof value.text === 'string' ? value.text : ''; if (status === 'error' || status === 'failed') return ''; if (attempt < 59) await delay(2000, undefined, { signal }); } return '';
  }
  const result = await jsonRequest(url, () => {
    if (spec.protocol === 'multipart') { const body = new FormData(); body.set('file', new Blob([new Uint8Array(audio.bytes)], { type: audio.mime }), audio.filename); body.set('model', config.model); if (config.language) body.set('language', config.language); return { method: 'POST', headers: authorization, body }; }
    const body = spec.protocol === 'chat' ? { model: config.model, messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'data:' + audio.mime + ';base64,' + audio.bytes.toString('base64') } }] }], ...(config.language ? { asr_options: { language: config.language } } : {}) } : { model: config.model, input_audio: { data: audio.bytes.toString('base64'), format: audio.format }, ...(config.language ? { language: config.language } : {}) };
    return { method: 'POST', headers: { ...authorization, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  }, signal);
  if (!result) return ''; if (spec.protocol !== 'chat') return typeof result.text === 'string' ? result.text : '';
  const first = Array.isArray(result.choices) ? result.choices[0] : null, message = object(first) && object(first.message) ? first.message : null; return typeof message?.content === 'string' ? message.content : '';
}
