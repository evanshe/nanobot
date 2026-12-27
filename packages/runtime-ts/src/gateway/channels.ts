import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute } from 'node:path';
import type { AgentLoop, AgentRuntime } from '../agent/loop.ts';
import { AgentLoopCancellation } from '../agent/loop.ts';
import { InboundMessage } from '../bus/index.ts';
import type { MessageBus, OutboundMessage } from '../bus/index.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { ChannelGrants } from './channel-access.ts';

const frameLimit = 8 * 1024 * 1024;
export type ChannelState = 'starting' | 'running' | 'failed' | 'stopped';
type WorkerOptions = {
  python: string; directory: string; policy: ConfigObject; toolHintMaxLength: number; sendMaxRetries: number; pairingChanged?: () => void;
  bus: MessageBus<AgentRuntime>; loop: AgentLoop; authorizeMedia: (path: string) => Promise<void>;
};
type DeliveryOutcome = 'sent' | 'unavailable' | 'rejected' | 'unknown';
type Delivery = { finish: (outcome: DeliveryOutcome) => void; timer: ReturnType<typeof setTimeout> };

class ChannelWorker {
  readonly states = new Map<string, ChannelState>();
  readonly #child;
  readonly #exit: Promise<void>;
  readonly #controller = new AbortController();
  readonly #deliveries = new Map<number, Delivery>();
  readonly #routes = new Map<string, Promise<void>>();
  readonly #options: WorkerOptions;
  readonly #name: string;
  #closed = false;
  #queued = 0;
  #sequence = 0;

  constructor(name: string, config: ConfigObject, options: WorkerOptions) {
    this.#name = name;
    this.#options = options;
    this.states.set(name, 'starting');
    this.#child = spawn(options.python, ['-IB', '-m', 'nanobot.cli.typescript_channel_transport', name, options.directory], {
      cwd: options.directory, env: { PATH: '/usr/bin:/bin', HOME: options.directory, LANG: 'C.UTF-8' },
      stdio: ['pipe', 'pipe', 'pipe'], detached: true,
    });
    this.#exit = new Promise(resolve => this.#child.once('close', () => { this.#disconnect(); resolve(); }));
    this.#child.on('error', () => this.#disconnect());
    this.#child.stdin.on('error', () => this.#disconnect());
    this.#child.stderr.resume();
    this.#child.stdout.setEncoding('utf8');
    let buffer = '';
    this.#child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          if (Buffer.byteLength(line) > frameLimit) throw new Error('channel frame exceeds capacity');
          const frame: unknown = JSON.parse(line);
          if (!object(frame)) throw new Error('invalid channel frame');
          this.#frame(frame);
        } catch {
          this.#disconnect();
          this.#terminate();
          return;
        }
      }
      if (Buffer.byteLength(buffer) > frameLimit) { this.#disconnect(); this.#terminate(); }
    });
    this.#write({ kind: 'start', config, policy: options.policy, toolHintMaxLength: options.toolHintMaxLength });
  }

  #owns(name: string): boolean { return name === this.#name || name.startsWith(this.#name + ':'); }

  #frame(frame: ConfigObject): void {
    if (frame.kind === 'status' && object(frame.states)) {
      this.states.clear();
      for (const [name, state] of Object.entries(frame.states)) {
        if (!this.#owns(name) || state !== 'starting' && state !== 'running' && state !== 'failed') throw new Error('invalid channel state');
        this.states.set(name, state);
      }
    } else if (frame.kind === 'receive' && typeof frame.id === 'number' && object(frame.message)) {
      const id = frame.id;
      void this.#receive(frame.message, id).catch(() => this.#write({ kind: 'ack', id, ok: false }));
    } else if (frame.kind === 'pairing_changed') {
      this.#options.pairingChanged?.();
    } else if (frame.kind === 'delivered' && typeof frame.id === 'number') {
      const delivery = this.#deliveries.get(frame.id);
      if (delivery) {
        clearTimeout(delivery.timer);
        this.#deliveries.delete(frame.id);
        const outcome = frame.outcome;
        delivery.finish(outcome === 'sent' || outcome === 'unavailable' || outcome === 'rejected' ? outcome : 'unknown');
      }
    } else throw new Error('invalid channel frame');
  }

  async #receive(raw: ConfigObject, id: number): Promise<void> {
    const { bus, loop, authorizeMedia } = this.#options;
    const { channel, sender_id: senderId, chat_id: chatId, content, session_key_override: sessionKey } = raw;
    if (this.#closed || typeof channel !== 'string' || !this.#owns(channel) || typeof senderId !== 'string' || typeof chatId !== 'string' || !chatId || typeof content !== 'string' || sessionKey != null && (typeof sessionKey !== 'string' || !sessionKey.startsWith(channel + ':'))) throw new Error('invalid channel input');
    const media: string[] = [];
    if (Array.isArray(raw.media)) for (const path of raw.media) {
      if (typeof path !== 'string' || !isAbsolute(path)) continue;
      try { await authorizeMedia(path); media.push(path); } catch { /* Outside the profile. */ }
    }
    const metadata = object(raw.metadata) ? Object.fromEntries(Object.entries(raw.metadata).filter(([key]) => !key.startsWith('_') && !['workspace_scope', 'webui_turn_id', 'session_mentions', 'local_media_paths'].includes(key))) : {};
    const streaming = object(raw.metadata) && raw.metadata._wants_stream === true;
    this.#controller.signal.throwIfAborted();
    bus.admission.check();
    const message = new InboundMessage({ channel, senderId, chatId, content, media, metadata, sessionKeyOverride: sessionKey as string | null, requireExistingSession: raw.require_existing_session === true,
      timestamp: typeof raw.timestamp === 'string' && Number.isFinite(Date.parse(raw.timestamp)) ? new Date(raw.timestamp) : undefined });
    const turn = loop.processMessage(message, { signal: this.#controller.signal, enableStreaming: streaming, allowInjection: true });
    this.#write({ kind: 'ack', id, ok: true });
    try {
      const result = await turn;
      if (result && (result.content || result.event) && !this.#controller.signal.aborted) {
        const response = result.event?.kind === 'command_result' && result.event.command === '/stop' ? { ...result, content: 'Stopped.', event: null } : result;
        await bus.publishOutbound(streaming && !response.event && response.content === result.content ? { ...response, event: { kind: 'streamed_response' } } : response);
      }
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError')) console.warn(`External channel turn failed for ${channel}`);
    }
  }

  route(message: OutboundMessage<AgentRuntime>): void {
    if (this.#closed || !this.#owns(message.channel) || this.#queued >= 256) return;
    const key = JSON.stringify([message.channel, message.chatId]);
    const release = this.#options.bus.admission.activity();
    this.#queued++;
    const task = (this.#routes.get(key) ?? Promise.resolve()).then(async () => {
      if (this.#controller.signal.aborted) return;
      const { channel, chatId, content, metadata, media, replyTo, buttons, event } = message;
      const payload = { channel, chat_id: chatId, content, metadata, media, reply_to: replyTo, buttons, event };
      const attempts = Math.max(1, Math.min(4, this.#options.sendMaxRetries));
      for (let attempt = 0; attempt < attempts && !this.#closed; attempt++) {
        const outcome = await this.#send(payload);
        if (outcome === 'sent' || this.#closed) return;
        if (outcome !== 'unavailable' || attempt + 1 === attempts) {
          console.warn(`External channel delivery failed for ${channel}`);
          return;
        }
        try { await delay(1000 * 2 ** attempt, undefined, { signal: this.#controller.signal }); }
        catch { return; }
      }
    }).finally(() => {
      this.#queued--;
      release();
      if (this.#routes.get(key) === task) this.#routes.delete(key);
    });
    this.#routes.set(key, task);
  }

  #send(message: object): Promise<DeliveryOutcome> {
    const id = ++this.#sequence;
    return new Promise<DeliveryOutcome>(finish => {
      const timer = setTimeout(() => { this.#deliveries.delete(id); finish('unknown'); this.#terminate(); }, 45000);
      this.#deliveries.set(id, { timer, finish });
      if (!this.#write({ kind: 'send', id, message })) {
        clearTimeout(timer);
        this.#deliveries.delete(id);
        finish('unknown');
      }
    });
  }

  #write(frame: object): boolean {
    if (this.#closed || this.#child.stdin.destroyed) return false;
    const line = JSON.stringify(frame) + '\n';
    if (Buffer.byteLength(line) > frameLimit) return false;
    this.#child.stdin.write(line);
    return true;
  }

  #disconnect(): void {
    this.#closed = true;
    this.#controller.abort(new AgentLoopCancellation('External channel transport disconnected', false));
    for (const name of this.states.keys()) this.states.set(name, 'failed');
    for (const delivery of this.#deliveries.values()) { clearTimeout(delivery.timer); delivery.finish('unknown'); }
    this.#deliveries.clear();
  }

  #terminate(): void {
    if (!this.#child.pid) return;
    try { process.kill(-this.#child.pid, 'SIGKILL'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#write({ kind: 'stop' })) this.#child.stdin.end();
    this.#disconnect();
    const timer = setTimeout(() => this.#terminate(), 5000);
    try { await this.#exit; await Promise.allSettled(this.#routes.values()); } finally { clearTimeout(timer); }
  }
}

/** Owns external channel process lifetime, inbound admission and ordered outbound delivery. */
export class GatewayChannels {
  readonly #workers = new Map<string, ChannelWorker>();
  readonly #detach: () => void;
  constructor(grants: ChannelGrants, options: WorkerOptions) {
    if (!isAbsolute(options.python)) throw new TypeError('Channel transports require an explicit Python interpreter');
    for (const [name, config] of Object.entries(grants)) if (config.enabled === true) this.#workers.set(name, new ChannelWorker(name, config, options));
    this.#detach = options.bus.subscribeOutbound(message => this.#workers.get(message.channel.split(':', 1)[0])?.route(message));
  }
  state(name: string): ChannelState | undefined { return this.#workers.get(name.split(':', 1)[0])?.states.get(name); }
  async close(): Promise<void> {
    this.#detach();
    await Promise.all(Array.from(this.#workers.values(), worker => worker.close()));
  }
}
