import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import contract from '../audio/transcription-contract.json' with { type: 'json' };
import { decodeTranscriptionAudio, effectiveTranscription, TranscriptionIngressError } from '../audio/transcription.ts';
import { transcribeWithProvider } from '../provider/transcription.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { RuntimeAdmission } from '../bus/admission.ts';
import type { ChatPeer } from './chat.ts';
import type { GatewayConfiguration } from './configuration.ts';
/** Connection-owned transient audio work; no replay cache, session or retained media path. */
export class GatewayTranscription {
  readonly #admission?: RuntimeAdmission; readonly #configuration: GatewayConfiguration; readonly #bases: readonly string[]; readonly #pending = new Map<Promise<void>, { peer: ChatPeer; controller: AbortController; bytes: number }>(); readonly #retired = new WeakSet<ChatPeer>(); readonly #detachPending?: () => void; #closed = false;
  constructor(configuration: GatewayConfiguration, bases: readonly string[], admission?: RuntimeAdmission) { this.#admission = admission; this.#configuration = configuration; this.#bases = Object.freeze([...bases]); this.#detachPending = admission?.registerPendingWork(() => this.#pending.size > 0); }
  dispatch(peer: ChatPeer, frame: ConfigObject): Promise<void> {
    const request = frame.request_id, valid = typeof request === 'string' && [...request].length > 0 && [...request].length <= 80, correlation: ConfigObject = valid ? { request_id: request } : {};
    const send = (event: string, payload: ConfigObject) => { if (!this.#closed && !this.#retired.has(peer)) peer.send({ event, ...correlation, ...payload }); };
    if (!valid) { send('transcription_error', { detail: 'invalid_request' }); return Promise.resolve(); }
    if (this.#closed || this.#retired.has(peer)) return Promise.resolve();
    try { this.#admission?.check(); } catch { send('transcription_error', { detail: 'busy' }); return Promise.resolve(); }
    const bytes = typeof frame.data_url === 'string' ? Buffer.byteLength(frame.data_url) : 0;
    if (this.#pending.size >= 4 || [...this.#pending.values()].filter(item => item.peer === peer).length >= 2 || [...this.#pending.values()].reduce((total, item) => total + item.bytes, bytes) > 96 * 1024 * 1024) { send('transcription_error', { detail: 'busy' }); return Promise.resolve(); }
    const controller = new AbortController(), task = (async () => {
      try {
        const config = await this.#configuration.run(config => effectiveTranscription(config, this.#configuration.environment)); controller.signal.throwIfAborted();
        const audio = decodeTranscriptionAudio(frame.data_url, config, frame.duration_ms), text = await transcribeWithProvider(config, audio, { approvedBases: this.#bases, environment: this.#configuration.environment, signal: controller.signal }); controller.signal.throwIfAborted();
        if (!text) throw new TranscriptionIngressError('empty'); send('transcription_result', { text });
      } catch (error) { if (!controller.signal.aborted) send('transcription_error', error instanceof TranscriptionIngressError ? { detail: error.detail, ...error.extra } : { detail: 'failed' }); }
    })();
    this.#pending.set(task, { peer, controller, bytes }); void task.finally(() => this.#pending.delete(task)).catch(() => {}); return task;
  }
  async transcribeFile(path: string, signal: AbortSignal): Promise<string> {
    const release = this.#admission?.activity();
    try {
      const config = await this.#configuration.run(config => effectiveTranscription(config, this.#configuration.environment));
      if (!config.enabled || !config.apiKey) return '';
      const extension = extname(path).toLowerCase();
      const spec = Object.values(contract.mimes).find(item => item.extension === extension);
      if (!spec) return '';
      signal.throwIfAborted();
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        const maximum = Math.max(1, config.maxUploadMb * 1024 * 1024 || 25 * 1024 * 1024);
        if (!info.isFile() || info.nlink !== 1 || info.size <= 0 || info.size > maximum) return '';
        const bytes = Buffer.alloc(info.size);
        const { bytesRead } = await file.read(bytes);
        signal.throwIfAborted();
        if (bytesRead !== info.size) return '';
        return await transcribeWithProvider(config, { bytes, filename: basename(path), mime: spec.request_mime, format: spec.format, stepfunFormat: spec.stepfun_format }, { approvedBases: this.#bases, environment: this.#configuration.environment, signal });
      } finally { await file.close(); }
    } finally { release?.(); }
  }
  async disconnect(peer: ChatPeer): Promise<void> { this.#retired.add(peer); const tasks = [...this.#pending].filter(([, entry]) => entry.peer === peer); for (const [, entry] of tasks) entry.controller.abort(); await Promise.allSettled(tasks.map(([task]) => task)); }
  async close(): Promise<void> { this.#closed = true; for (const entry of this.#pending.values()) entry.controller.abort(); await Promise.allSettled([...this.#pending.keys()]); this.#detachPending?.(); }
}
