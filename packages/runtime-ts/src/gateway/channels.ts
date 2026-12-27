import { privateWorkerEnvironment } from './private-environment.ts';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { AgentLoop, AgentRuntime } from '../agent/loop.ts';
import { AgentLoopCancellation } from '../agent/loop.ts';
import { InboundMessage } from '../bus/index.ts';
import type { MessageBus, OutboundMessage } from '../bus/index.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { GatewayChannelCommands } from './channel-commands.ts';
import type { ChannelGrants } from './channel-access.ts';
import { GatewayReadError } from './reads.ts';
import { allowedChannelInstances } from './channel-settings.ts';

const frameLimit = 8 * 1024 * 1024;
const outboundCapacity = 256;
export type ChannelState = 'starting' | 'running' | 'failed' | 'stopped';
type WorkerOptions = {
  python: string; directory: string; policy: ConfigObject; toolHintMaxLength: number; sendMaxRetries: number; pairingChanged?: () => void; channelProxy?: string; workspace: string; connects: readonly string[];
  bus: MessageBus<AgentRuntime>; loop: AgentLoop; commands: GatewayChannelCommands; authorizeMedia: (path: string) => Promise<void>; transcribe: (path: string, signal: AbortSignal) => Promise<string>;
};
type DeliveryOutcome = 'sent' | 'unavailable' | 'rejected' | 'unknown';
type Delivery = { finish: (outcome: DeliveryOutcome) => void; timer: ReturnType<typeof setTimeout> };
type Control = { resolve: (result: ConfigObject) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

class ChannelWorker {
  readonly states = new Map<string, ChannelState>();
  readonly #child;
  readonly #exit: Promise<void>;
  readonly #controller = new AbortController();
  readonly #deliveries = new Map<number, Delivery>();
  readonly #controls = new Map<number, Control>();
  readonly #routes = new Map<string, Promise<boolean>>();
  readonly #outboundWaiters = new Set<() => void>();
  readonly #replyFingerprints = new Map<string, string>();
  readonly #options: WorkerOptions;
  readonly #name: string;
  #closed = false;
  #connecting = false;
  #queued = 0;
  #activeIngress = 0;
  readonly #seen = new Set<string>();
  #sequence = 0;

  constructor(name: string, config: ConfigObject, options: WorkerOptions) {
    this.#name = name;
    this.#options = options;
    for (const [id, instance] of allowedChannelInstances(name, config)) {
      const runtime = id === 'default' ? name : name + '.' + id;
      this.states.set(runtime, (instance.enabled ?? config.enabled) === true ? 'starting' : 'stopped');
    }
    this.#child = spawn(options.python, ['-IB', '-m', 'nanobot.cli.typescript_channel_transport', name, options.directory], {
      cwd: options.directory, env: privateWorkerEnvironment(options.directory),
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
    this.#write({ kind: 'start', config, policy: options.policy, toolHintMaxLength: options.toolHintMaxLength, proxy: options.channelProxy ?? '', workspace: options.workspace, connect: options.connects.includes(name) });
  }

  #owns(name: string): boolean { return name === this.#name || name.startsWith(this.#name + '.'); }

  #frame(frame: ConfigObject): void {
    if (frame.kind === 'status' && object(frame.states)) {
      this.#connecting = frame.connecting === true;
      this.states.clear();
      for (const [name, state] of Object.entries(frame.states)) {
        if (!this.#owns(name) || state !== 'starting' && state !== 'running' && state !== 'failed') throw new Error('invalid channel state');
        this.states.set(name, state);
      }
    } else if (frame.kind === 'receive' && typeof frame.id === 'number' && object(frame.message)) {
      const id = frame.id;
      void this.#receive(frame.message, id).catch(() => this.#write({ kind: 'ack', id, ok: false }));
    } else if (frame.kind === 'control_result' && typeof frame.id === 'number') {
      const pending = this.#controls.get(frame.id);
      if (!pending) return;
      this.#controls.delete(frame.id);
      clearTimeout(pending.timer);
      if (object(frame.result)) { this.#connecting = frame.connecting === true; pending.resolve(frame.result); }
      else pending.reject(new GatewayReadError(typeof frame.status === 'number' && frame.status >= 400 && frame.status <= 599 ? frame.status : 503, typeof frame.error === 'string' ? frame.error : 'Channel management is unavailable'));
    } else if (frame.kind === 'transcribe' && typeof frame.id === 'number' && typeof frame.path === 'string') {
      const { id, path } = frame;
      void this.#transcribe(path).then(text => this.#write({ kind: 'transcribed', id, text }));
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

  async #transcribe(path: string): Promise<string> {
    if (!isAbsolute(path) || this.#closed) return '';
    const mediaRelative = relative(join(this.#options.directory, 'media'), path);
    if (!mediaRelative || mediaRelative === '..' || mediaRelative.startsWith('..' + sep) || isAbsolute(mediaRelative)) return '';
    try {
      await this.#options.authorizeMedia(path);
      const signal = AbortSignal.any([this.#controller.signal, AbortSignal.timeout(70000)]);
      return (await this.#options.transcribe(path, signal)).slice(0, 100000);
    } catch { return ''; }
  }

  async #receive(raw: ConfigObject, id: number): Promise<void> {
    const { bus, loop, authorizeMedia } = this.#options;
    const { channel, sender_id: senderId, chat_id: chatId, content, session_key_override: sessionKey } = raw;
    if (this.#closed || this.#activeIngress >= 128 || typeof channel !== 'string' || !this.#owns(channel) || typeof senderId !== 'string' || typeof chatId !== 'string' || !chatId || typeof content !== 'string' || sessionKey != null && (typeof sessionKey !== 'string' || !sessionKey.startsWith(channel + ':'))) throw new Error('invalid channel input');
    const media: string[] = [];
    if (Array.isArray(raw.media)) for (const path of raw.media) {
      if (typeof path !== 'string' || !isAbsolute(path)) continue;
      try { await authorizeMedia(path); media.push(path); } catch { /* Outside the profile. */ }
    }
    const metadata = object(raw.metadata) ? Object.fromEntries(Object.entries(raw.metadata).filter(([key]) => !key.startsWith('_') && !['workspace_scope', 'webui_turn_id', 'session_mentions', 'local_media_paths'].includes(key))) : {};
    const origin = metadata.message_id;
    const seenKey = typeof origin === 'number' || typeof origin === 'string' && origin ? JSON.stringify([channel, chatId, origin]) : null;
    if (seenKey && this.#seen.has(seenKey)) {
      this.#write({ kind: 'ack', id, ok: true });
      return;
    }
    const streaming = object(raw.metadata) && raw.metadata._wants_stream === true;
    this.#controller.signal.throwIfAborted();
    bus.admission.check();
    const message = new InboundMessage({ channel, senderId, chatId, content, media, metadata, sessionKeyOverride: sessionKey as string | null, requireExistingSession: raw.require_existing_session === true,
      timestamp: typeof raw.timestamp === 'string' && Number.isFinite(Date.parse(raw.timestamp)) ? new Date(raw.timestamp) : undefined });
    const signal = this.#controller.signal;
    const release = bus.admission.activity();
    this.#activeIngress++;
    if (seenKey) {
      this.#seen.add(seenKey);
      if (this.#seen.size > 2000) this.#seen.delete(this.#seen.values().next().value!);
    }
    const turn = (async () => {
      const command = await this.#options.commands.run(message, signal);
      return command ?? loop.processMessage(message, { signal, enableStreaming: streaming, allowInjection: true });
    })();
    this.#write({ kind: 'ack', id, ok: true });
    try {
      const result = await turn;
      if (result && (result.content || result.event) && !this.#controller.signal.aborted) {
        const response = result.event?.kind === 'command_result' && result.event.command === '/stop' ? { ...result, content: 'Stopped.' } : result;
        await bus.publishOutbound(streaming && !response.event && response.content === result.content ? { ...response, event: { kind: 'streamed_response' } } : response);
      }
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError')) console.warn(`External channel turn failed for ${channel}`);
    } finally { this.#activeIngress--; release(); }
  }

  publish(message: OutboundMessage<AgentRuntime>): void | Promise<void> {
    const full = this.#queued >= outboundCapacity;
    const pending = this.route(message).then(() => {}, () => console.warn('External channel delivery was interrupted'));
    if (full) return pending;
  }

  #waitForOutboundRoom(signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const wake = () => {
        this.#outboundWaiters.delete(wake);
        signal.removeEventListener('abort', wake);
        resolve();
      };
      this.#outboundWaiters.add(wake);
      signal.addEventListener('abort', wake, { once: true });
    });
  }

  async route(message: OutboundMessage<AgentRuntime>, callerSignal?: AbortSignal, current?: () => Promise<boolean>): Promise<boolean> {
    if (this.#closed || !this.#owns(message.channel)) return false;
    const signal = callerSignal ? AbortSignal.any([callerSignal, this.#controller.signal]) : this.#controller.signal;
    const { content, event, metadata } = message;
    while (this.#queued >= outboundCapacity && !signal.aborted) {
      if (event?.kind === 'progress' || event?.kind === 'file_edit') return false;
      await this.#waitForOutboundRoom(signal);
    }
    if (signal.aborted) return false;
    const key = JSON.stringify([message.channel, message.chatId]);
    if (content.trim() && !event && !message.delivery) {
      const fingerprint = content.trim().replace(/\s+/gu, ' ');
      const origin = metadata.origin_message_id;
      if (typeof origin === 'string' && origin && this.#replyFingerprints.get(JSON.stringify([key, origin])) === fingerprint) return false;
      for (const source of [origin, metadata.message_id]) if (typeof source === 'string' && source) {
        const id = JSON.stringify([key, source]);
        this.#replyFingerprints.delete(id);
        this.#replyFingerprints.set(id, fingerprint);
      }
      if (this.#replyFingerprints.size > 1000) this.#replyFingerprints.delete(this.#replyFingerprints.keys().next().value!);
    }
    const release = this.#options.bus.admission.activity();
    this.#queued++;
    const task = (this.#routes.get(key) ?? Promise.resolve()).catch(() => false).then(async () => {
      if (signal.aborted) return false;
      const { channel, chatId, content, metadata, media, replyTo, buttons, event } = message;
      const payload = { channel, chat_id: chatId, content, metadata, media, reply_to: replyTo, buttons, event, delivery_id: message.deliveryId ?? message.delivery?.runId };
      const attempts = Math.max(1, Math.min(4, this.#options.sendMaxRetries));
      for (let attempt = 0; attempt < attempts && !this.#closed; attempt++) {
        if (signal.aborted || current && !await current()) return false;
        if (signal.aborted) return false;
        const outcome = await this.#send(payload);
        if (outcome === 'sent') return true;
        if (this.#closed) return false;
        if (outcome !== 'unavailable' || attempt + 1 === attempts) {
          console.warn(`External channel delivery failed for ${channel}`);
          return false;
        }
        try { await delay(1000 * 2 ** attempt, undefined, { signal }); }
        catch { return false; }
      }
      return false;
    }).finally(() => {
      this.#queued--;
      for (const wake of this.#outboundWaiters) wake();
      release();
      if (this.#routes.get(key) === task) this.#routes.delete(key);
    });
    this.#routes.set(key, task);
    return task;
  }

  get hasPendingSetup(): boolean { return !this.#closed && (this.#connecting || this.#controls.size > 0); }

  control(kind: 'validate' | 'connect', payload: ConfigObject): Promise<ConfigObject> {
    if (this.#closed) return Promise.reject(new GatewayReadError(503, 'Channel management is unavailable'));
    if (this.#controls.size >= 4) return Promise.reject(new GatewayReadError(429, 'Channel management is busy'));
    const id = ++this.#sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#controls.delete(id);
        reject(new GatewayReadError(504, 'Channel management timed out'));
      }, 60000);
      this.#controls.set(id, { resolve, reject, timer });
      if (!this.#write({ kind, id, payload })) {
        this.#controls.delete(id);
        clearTimeout(timer);
        reject(new GatewayReadError(503, 'Channel management is unavailable'));
      }
    });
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
    for (const request of this.#controls.values()) {
      clearTimeout(request.timer);
      request.reject(new GatewayReadError(503, 'Channel management is unavailable'));
    }
    this.#controls.clear();
  }

  #terminate(): void {
    if (!this.#child.pid) return;
    try { process.kill(process.platform === 'win32' ? this.#child.pid : -this.#child.pid, 'SIGKILL'); } catch (error) {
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
  readonly #detachPending: () => void;
  readonly #options: WorkerOptions;
  #closed = false;
  constructor(grants: ChannelGrants, options: WorkerOptions, parked = false) {
    if (!isAbsolute(options.python)) throw new TypeError('Channel transports require an explicit Python interpreter');
    this.#options = options;
    if (!parked) this.start(grants);
    this.#detach = options.bus.subscribeOutbound(message => this.#workers.get(message.channel.split('.', 1)[0])?.publish(message));
    this.#detachPending = options.bus.admission.registerPendingWork(() => [...this.#workers.values()].some(worker => worker.hasPendingSetup));
  }
  start(grants: ChannelGrants): void {
    if (this.#closed) return;
    for (const [name, config] of Object.entries(grants)) {
      if (!this.#workers.has(name) && this.#enabled(name, config)) this.#workers.set(name, new ChannelWorker(name, config, this.#options));
    }
  }
  #enabled(name: string, config: ConfigObject): boolean {
    return [...allowedChannelInstances(name, config).values()].some(instance => (instance.enabled ?? config.enabled) === true);
  }
  async replace(name: string, config: ConfigObject): Promise<void> {
    const previous = this.#workers.get(name);
    if (previous) {
      this.#workers.delete(name);
      await previous.close();
    }
    if (!this.#closed && this.#enabled(name, config)) this.#workers.set(name, new ChannelWorker(name, config, this.#options));
  }
  control(name: string, config: ConfigObject, operation: 'validate' | 'connect', payload: ConfigObject): Promise<ConfigObject> {
    if (this.#closed) return Promise.reject(new GatewayReadError(503, 'Channel management is unavailable'));
    let worker = this.#workers.get(name);
    if (!worker) {
      worker = new ChannelWorker(name, config, this.#options);
      this.#workers.set(name, worker);
    }
    return worker.control(operation, payload);
  }
  hasActive(name: string): boolean {
    const state = this.state(name);
    return state === 'running' || state === 'starting';
  }
  deliver(message: OutboundMessage<AgentRuntime>, signal: AbortSignal, current: () => Promise<boolean>): Promise<boolean> {
    return this.#workers.get(message.channel.split('.', 1)[0])?.route(message, signal, current) ?? Promise.resolve(false);
  }
  state(name: string): ChannelState | undefined { return this.#workers.get(name.split('.', 1)[0])?.states.get(name); }
  async close(): Promise<void> {
    this.#closed = true;
    this.#detach();
    this.#detachPending();
    await Promise.all(Array.from(this.#workers.values(), worker => worker.close()));
  }
}
