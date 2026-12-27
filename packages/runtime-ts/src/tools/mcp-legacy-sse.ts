import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { Agent } from 'node:http';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { ScopedHttpClient } from '../execution/http.ts';
import type { OutboundNetworkPolicy } from '../security/network.ts';
import { McpResponseLostError } from './mcp.ts';
import type { McpTransport } from './mcp.ts';

type Options = { policy: OutboundNetworkPolicy; headers: Readonly<Record<string, string>>; allowLoopback: boolean; timeoutMs: number;
  agent?: (url: URL) => Agent; authorization?: (signal?: AbortSignal) => Promise<string>;
};

/** The legacy server sends RPC replies on a GET stream and advertises a same-origin POST endpoint. */
export class McpLegacySseTransport implements McpTransport {
  readonly #options: Options;
  readonly #endpoint: URL;
  readonly #client: ScopedHttpClient;
  readonly #controller = new AbortController();
  readonly #pending = new Map<string, { resolve: (value: ConfigObject) => void; reject: (reason: unknown) => void }>();
  get ended(): AbortSignal { return this.#controller.signal; }
  #stream?: Promise<void>;
  #postEndpoint?: Promise<URL>;

  constructor(endpoint: string, options: Options) {
    this.#endpoint = new URL(endpoint);
    this.#options = options;
    this.#client = new ScopedHttpClient(options.policy, options.agent);
  }

  async #headers(signal: AbortSignal): Promise<Record<string, string>> {
    const headers = { ...this.#options.headers };
    if (this.#options.authorization) headers.authorization = await this.#options.authorization(signal);
    return headers;
  }

  #open(): Promise<URL> {
    if (this.#postEndpoint) return this.#postEndpoint;
    this.#postEndpoint = new Promise<URL>((resolve, reject) => {
      const decoder = new StringDecoder('utf8');
      let buffer = '', event = '', data: string[] = [], eventBytes = 0, declared = false;
      const frame = (chunk: Buffer) => {
        buffer += decoder.write(chunk);
        if (buffer.length > 1024 * 1024) throw new Error('MCP legacy SSE event exceeds capacity');
        let newline: number;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/u, '');
          buffer = buffer.slice(newline + 1);
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) {
            eventBytes += Buffer.byteLength(line);
            if (eventBytes > 1024 * 1024 || data.length >= 4096) throw new Error('MCP legacy SSE event exceeds capacity');
            data.push(line.slice(5).replace(/^ /u, ''));
          }
          else if (line === '') {
            if (data.length) {
              const text = data.join('\n');
              if (event === 'endpoint') {
                const target = new URL(text, this.#endpoint);
                if (declared || target.origin !== this.#endpoint.origin || target.username || target.password || target.hash) {
                  throw new Error('MCP legacy SSE endpoint is outside its approved origin');
                }
                declared = true;
                resolve(target);
              } else {
                const raw: unknown = JSON.parse(text);
                if (object(raw) && raw.jsonrpc === '2.0' && typeof raw.id === 'string') {
                  const pending = this.#pending.get(raw.id);
                  if (raw.error !== undefined) pending?.reject(new Error('MCP server rejected the request'));
                  else if (object(raw.result)) pending?.resolve(raw.result);
                  else pending?.reject(new Error('Invalid MCP result'));
                }
              }
            }
            event = ''; data = []; eventBytes = 0;
          }
        }
        return false;
      };
      const signal = this.#controller.signal;
      this.#stream = (async () => {
        try {
          const headers = { ...await this.#headers(signal), accept: 'text/event-stream' };
          await this.#client.get(this.#endpoint.href, { headers, signal, retainBody: false, requireStatus: 200, stopWhen: frame,
            maxBytes: 64 * 1024 * 1024, timeoutMs: 3_600_000, allowLoopback: this.#options.allowLoopback, followRedirects: false });
          throw new Error('MCP legacy SSE stream ended');
        } catch (error) {
          reject(error);
          for (const pending of this.#pending.values()) pending.reject(new McpResponseLostError(error));
          this.#pending.clear();
          this.#controller.abort(error);
        }
      })();
    });
    return this.#postEndpoint;
  }

  async #send(method: string, params: ConfigObject, signal: AbortSignal, id?: string, submitting?: () => void): Promise<void> {
    signal.throwIfAborted();
    const endpoint = await new Promise<URL>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      void this.#open().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
    signal.throwIfAborted();
    const headers = { ...await this.#headers(signal), 'content-type': 'application/json' };
    submitting?.();
    const response = await this.#client.request(endpoint.href, { method: 'POST', headers, signal, allowLoopback: this.#options.allowLoopback,
      body: JSON.stringify({ jsonrpc: '2.0', ...(id ? { id } : {}), method, params }), maxBytes: 64 * 1024 });
    if (response.status < 200 || response.status >= 300) throw new Error('MCP legacy SSE POST was rejected');
  }

  async request(method: string, params: ConfigObject, caller?: AbortSignal): Promise<ConfigObject> {
    if (this.#pending.size >= 256) throw new Error('MCP legacy SSE pending request budget exceeded');
    const signal = AbortSignal.any([this.#controller.signal, AbortSignal.timeout(this.#options.timeoutMs), ...caller ? [caller] : []]);
    signal.throwIfAborted();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      let submitted = false;
      const finish = (failure?: unknown, value?: ConfigObject) => {
        this.#pending.delete(id);
        signal.removeEventListener('abort', abort);
        if (failure !== undefined) reject(failure);
        else resolve(value!);
      };
      const loss = (error: unknown) => submitted && method === 'tools/call' && !caller?.aborted ? new McpResponseLostError(error) : error;
      const abort = () => finish(loss(signal.reason));
      this.#pending.set(id, { resolve: value => finish(undefined, value), reject: error => finish(error) });
      signal.addEventListener('abort', abort, { once: true });
      void this.#send(method, params, signal, id, () => { submitted = true; }).catch(error => finish(loss(error)));
    });
  }

  notify(method: string, params: ConfigObject, caller?: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([this.#controller.signal, AbortSignal.timeout(this.#options.timeoutMs), ...caller ? [caller] : []]);
    return this.#send(method, params, signal);
  }

  async close(): Promise<void> {
    this.#controller.abort();
    this.#client.close();
    await this.#stream;
  }
}
