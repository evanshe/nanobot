import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { ChatResponse } from './chat.ts';
import { ChatTransportError } from './errors.ts';
import { consumeResponses, responsesCompactionFeatures, unsupportedResponses } from './responses.ts';
import { responseFingerprint, responseInputFingerprint, responseItems, snapshotCapture } from './responses-state.ts';
import type { ResponsesCapture } from './responses-state.ts';
import type { ProviderProxy } from './proxy.ts';
import type { NativeCallbacks } from './native-messages.ts';

type Entry = {
  socket?: WebSocket; active: boolean; httpOnly: boolean; failures: number;
  responseId?: string; properties?: string; input?: string; length: number;
};

const knownCode = (value: unknown): string | undefined => typeof value === 'string' && /^[a-zA-Z0-9_.:/\[\]-]{1,160}$/u.test(value) ? value : undefined;
class WebSocketProtocolError extends ChatTransportError {
  readonly code?: string;
  constructor(event: ConfigObject, status?: number) {
    const payload = object(event.response) ? event.response : event;
    const fields = object(payload.error) ? payload.error : payload;
    const headers = new Headers();
    if (object(event.headers)) for (const name of ['retry-after', 'retry-after-ms', 'x-should-retry']) {
      const value = event.headers[name];
      if (typeof value === 'string' && value.length <= 128 && !/[\x00-\x1f\x7f]/u.test(value)) headers.set(name, value);
    }
    const code = knownCode(fields.code), kind = knownCode(fields.type), param = knownCode(fields.param);
    const message = status ? `HTTP ${status}: Responses WebSocket request failed` : 'Responses WebSocket request failed';
    const details = new ChatTransportError(message, { status, payload: fields });
    const feature = responsesCompactionFeatures.find(name => unsupportedResponses(details, [name]));
    // Project a recognized field without retaining the remote message or input.
    const sanitized = { code: feature ? 'unknown_parameter' : code ?? null, type: kind ?? null, param: feature ?? param ?? null };
    const retryableCode = ['server_error', 'internal_server_error', 'overloaded', 'timeout'].some(value => value === code || value === kind);
    const advice = headers.get('x-should-retry')?.trim().toLowerCase();
    const shouldRetry = advice === 'true' ? true : advice === 'false' ? false : retryableCode || status !== undefined && status >= 500 ? true : undefined;
    super(message, { status, headers, payload: sanitized, shouldRetry });
    this.code = code;
  }
}
class TransportInterrupted extends ChatTransportError {}

function decodeBytes(value: RawData): Buffer {
  if (Array.isArray(value)) return Buffer.concat(value);
  return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

class WebSocketEvents {
  readonly #socket: WebSocket;
  readonly #signal: AbortSignal;
  readonly #limit: number;
  readonly #queue: Buffer[] = [];
  #size = 0;
  #cause?: unknown;
  #resume?: () => void;
  #message = (value: RawData, binary: boolean) => {
    const bytes = decodeBytes(value);
    if (binary || this.#queue.length >= 256 || this.#size + bytes.length > 32 * 1024 * 1024) {
      this.#fail(new TransportInterrupted('Invalid Responses WebSocket event stream', { kind: 'connection' }));
      this.#socket.terminate();
      return;
    }
    this.#queue.push(bytes);
    this.#size += bytes.length;
    this.#resume?.();
  };
  #interrupted = () => this.#fail(new TransportInterrupted('Responses WebSocket connection interrupted', { kind: 'connection' }));
  #abort = () => this.#fail(this.#signal.reason);
  constructor(socket: WebSocket, signal: AbortSignal, limit: number) {
    this.#socket = socket;
    this.#signal = signal;
    this.#limit = limit;
    socket.on('message', this.#message);
    socket.on('close', this.#interrupted);
    socket.on('error', this.#interrupted);
    signal.addEventListener('abort', this.#abort, { once: true });
  }
  #fail(cause: unknown): void { this.#cause ??= cause; this.#resume?.(); }
  async *read(): AsyncGenerator<ConfigObject> {
    while (true) {
      this.#signal.throwIfAborted();
      const frame = this.#queue.shift();
      if (!frame) {
        if (this.#cause) throw this.#cause;
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => this.#fail(new TransportInterrupted('Responses WebSocket stalled', { kind: 'timeout' })), this.#limit);
          this.#resume = () => { clearTimeout(timer); this.#resume = undefined; resolve(); };
        });
        continue;
      }
      this.#size -= frame.length;
      let raw: unknown;
      try { raw = JSON.parse(frame.toString('utf8')); } catch { throw new TransportInterrupted('Invalid Responses WebSocket JSON', { kind: 'connection' }); }
      if (!object(raw)) throw new TransportInterrupted('Invalid Responses WebSocket JSON', { kind: 'connection' });
      if (raw.type === 'error' || raw.type === 'response.failed') {
        const nested = object(raw.response) ? raw.response : {};
        const status = [raw.status, raw.status_code, nested.status, nested.status_code].find((value): value is number => typeof value === 'number' && value >= 400 && value <= 599);
        throw new WebSocketProtocolError(raw, status);
      }
      yield raw;
    }
  }
  detach(): void {
    this.#socket.off('message', this.#message);
    this.#socket.off('close', this.#interrupted);
    this.#socket.off('error', this.#interrupted);
    this.#signal.removeEventListener('abort', this.#abort);
    this.#resume?.();
  }
}

export class ResponsesWebSocketPool {
  readonly #sessions = new Map<string, Entry>();
  #closed = false;
  readonly #proxy?: ProviderProxy;
  constructor(proxy?: ProviderProxy) { this.#proxy = proxy; }

  #reset(entry: Entry): void {
    const socket = entry.socket;
    entry.socket = undefined;
    entry.responseId = undefined;
    entry.properties = undefined;
    entry.input = undefined;
    entry.length = 0;
    socket?.terminate();
  }

  async #connect(entry: Entry, url: string, headers: Headers, signal: AbortSignal): Promise<boolean> {
    this.#reset(entry);
    signal.throwIfAborted();
    const address = new URL(url);
    address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
    const upgrade = new Headers(headers);
    for (const name of ['accept', 'content-type', 'openai-beta']) upgrade.delete(name);
    upgrade.set('openai-beta', 'responses_websockets=2026-02-06');
    const socket = new WebSocket(address, { headers: Object.fromEntries(upgrade), followRedirects: false, handshakeTimeout: 15_000, maxPayload: 16 * 1024 * 1024, agent: this.#proxy?.agent(address.protocol) });
    socket.on('error', () => {}); // An idle socket can fail without a caller.
    entry.socket = socket;
    return new Promise<boolean>((resolve, reject) => {
      const cleanup = () => {
        socket.off('open', ready);
        socket.off('error', fallback);
        socket.off('unexpected-response', refused);
        socket.off('close', fallback);
        signal.removeEventListener('abort', cancel);
      };
      const ready = () => { cleanup(); resolve(true); };
      const fallback = () => { cleanup(); entry.httpOnly = true; this.#reset(entry); resolve(false); };
      const cancel = () => { cleanup(); this.#reset(entry); reject(signal.reason); };
      const refused = (_request: unknown, response: { statusCode?: number; destroy(): void }) => {
        const status = response.statusCode;
        response.destroy();
        if (status === 426) fallback();
        else { cleanup(); this.#reset(entry); reject(new WebSocketProtocolError({}, status)); }
      };
      socket.once('open', ready);
      socket.once('error', fallback);
      socket.once('close', fallback);
      socket.once('unexpected-response', refused);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    });
  }

  async request(url: string, headers: Headers, session: string, body: ConfigObject, callbacks: NativeCallbacks, signal: AbortSignal, idle: number, onRequest: () => void): Promise<{ result: ChatResponse; capture: ResponsesCapture } | null> {
    if (this.#closed) throw new Error('Responses WebSocket pool is closed');
    signal.throwIfAborted();
    let entry = this.#sessions.get(session);
    if (entry?.active || entry?.httpOnly) return null;
    if (!entry && this.#sessions.size >= 32) {
      const inactive = [...this.#sessions].find(([, item]) => !item.active);
      if (!inactive) return null;
      this.#reset(inactive[1]);
      this.#sessions.delete(inactive[0]);
    }
    entry ??= { active: false, httpOnly: false, failures: 0, length: 0 };
    this.#sessions.delete(session);
    this.#sessions.set(session, entry);
    entry.active = true;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (entry.socket?.readyState !== WebSocket.OPEN && !await this.#connect(entry, url, headers, signal)) return null;
        const socket = entry.socket!;
        const { input: _input, stream: _stream, previous_response_id: _previous, background: _background, type: _type, ...properties } = body;
        const fingerprint = responseFingerprint(properties), inputs = responseItems(body.input);
        const continued = entry.responseId && entry.properties === fingerprint && inputs.length >= entry.length &&
          responseInputFingerprint(inputs.slice(0, entry.length)) === entry.input;
        const payload = { ...properties, type: 'response.create', input: continued ? inputs.slice(entry.length) : inputs, ...(continued ? { previous_response_id: entry.responseId } : {}) };
        const transport = new WebSocketEvents(socket, signal, idle), capture: ResponsesCapture = { items: new Map() };
        let visible = false;
        const observe = <T>(handler: (value: T) => Promise<void>) => async (value: T) => { visible = true; await handler(value); };
        try {
          signal.throwIfAborted();
          socket.send(JSON.stringify(payload));
          onRequest();
          const result = await consumeResponses(transport.read(), {
            content: observe(callbacks.content), reasoning: observe(callbacks.reasoning), tool: observe(callbacks.tool),
          }, capture);
          entry.failures = 0;
          const output = snapshotCapture(capture), id = knownCode(capture.completed?.id);
          if (id && capture.completed && (!capture.completed.status || capture.completed.status === 'completed') && output.length && result.finish_reason !== 'refusal') {
            const replay = [...inputs, ...output];
            entry.input = responseInputFingerprint(replay);
            entry.length = replay.length;
            entry.properties = fingerprint;
            entry.responseId = id;
          } else {
            entry.responseId = undefined;
          }
          return { result, capture };
        } catch (error) {
          if (!attempt && !visible && error instanceof WebSocketProtocolError && (continued && error.code === 'previous_response_not_found' || error.code === 'websocket_connection_limit_reached')) {
            this.#reset(entry);
            continue;
          }
          if (error instanceof TransportInterrupted) {
            entry.failures++;
            if (entry.failures >= 3) entry.httpOnly = true;
          }
          signal.throwIfAborted();
          if (visible && error instanceof ChatTransportError) throw new ChatTransportError(error.message, { status: error.status ?? undefined, kind: error.kind ?? undefined, headers: error.headers, payload: error.payload ?? undefined, shouldRetry: false });
          throw error;
        } finally { transport.detach(); }
      }
      throw new TransportInterrupted('Responses WebSocket continuation failed', { kind: 'connection' });
    } catch (error) { this.#reset(entry); throw error; }
    finally { entry.active = false; }
  }

  close(): void {
    this.#closed = true;
    for (const entry of this.#sessions.values()) this.#reset(entry);
  }
}
