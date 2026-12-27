import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Agent, IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { OutboundNetworkPolicy } from '../security/network.ts';

export class RedirectLimitError extends Error {}
export interface HttpRequestOptions { signal?: AbortSignal; maxBytes?: number; timeoutMs?: number; allowLoopback?: boolean; followRedirects?: boolean; skipBodyForStatus?: readonly number[]; rejectOversizedContentLength?: boolean; method?: 'GET' | 'POST' | 'DELETE'; headers?: Readonly<Record<string, string>>; body?: string; stopWhen?: (chunk: Buffer) => boolean; retainBody?: boolean; requireStatus?: number }
export interface HttpGetResult { status: number; headers: IncomingMessage['headers']; body: Buffer; chain: readonly string[] }
/** Direct requests pin the validated DNS answer. Environment proxies are deliberately not inherited. */
export class ScopedHttpClient {
  readonly #policy: OutboundNetworkPolicy;
  readonly #agent?: (url: URL) => Agent;
  readonly #active = new Set<AbortController>();
  #closed = false;
  constructor(policy = new OutboundNetworkPolicy(), agent?: (url: URL) => Agent) { this.#policy = policy; this.#agent = agent; }
  get(input: string, options: HttpRequestOptions = {}): Promise<HttpGetResult> { return this.request(input, { ...options, method: 'GET', body: undefined }); }
  async request(input: string, options: HttpRequestOptions = {}): Promise<HttpGetResult> {
    if (this.#closed) throw new Error('HTTP client is closed');
    const maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
    const timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('Invalid HTTP budget');
    const owner = new AbortController();
    const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(timeoutMs), ...(options.signal ? [options.signal] : [])]);
    this.#active.add(owner);
    const chain = [input];
    const headers = { ...options.headers };
    try {
      for (let hop = 0; hop <= 5; hop++) {
        const { url, addresses } = await this.#policy.resolveTarget(chain.at(-1)!, { signal, allowLoopback: options.allowLoopback });
        signal.throwIfAborted();
        const response = await new Promise<IncomingMessage>((resolve, reject) => {
          const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
            agent: this.#agent?.(url) ?? false, signal, method: options.method ?? 'GET', headers,
            lookup: (_hostname, settings, callback) => {
              const selected = addresses.filter(address => !settings.family || isIP(address) === settings.family);
              if (!selected.length) { callback(new Error('No validated address for requested family'), '', 0); return; }
              if (settings.all) callback(null, selected.map(address => ({ address, family: isIP(address) })));
              else callback(null, selected[0], isIP(selected[0]));
            },
          }, resolve);
          request.once('error', reject);
          request.end(options.body);
        });
        try {
          const location = response.headers.location;
          if (options.followRedirects !== false && (options.method === undefined || options.method === 'GET') && [301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && location) {
            const next = new URL(location, url);
            if (next.origin !== url.origin) for (const key of Object.keys(headers)) if (['authorization', 'cookie', 'proxy-authorization'].includes(key.toLowerCase())) delete headers[key];
            chain.push(next.href);
            continue;
          }
          if (options.requireStatus !== undefined && response.statusCode !== options.requireStatus) throw new Error('Unexpected HTTP response status');
          if (options.skipBodyForStatus?.includes(response.statusCode ?? 0)) return { status: response.statusCode ?? 0, headers: response.headers, body: Buffer.alloc(0), chain };
          const declared = response.headers['content-length'];
          if (options.rejectOversizedContentLength && typeof declared === 'string' && /^\d+$/.test(declared) && BigInt(declared) > BigInt(maxBytes)) throw new RangeError('HTTP response exceeds byte budget');
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of response) {
            signal.throwIfAborted();
            const bytes = Buffer.from(chunk);
            size += bytes.length;
            if (size > maxBytes) throw new RangeError('HTTP response exceeds byte budget');
            if (options.retainBody !== false) chunks.push(bytes);
            if (options.stopWhen?.(bytes)) break;
          }
          signal.throwIfAborted();
          return { status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks), chain };
        } finally { response.destroy(); }
      }
      throw new RedirectLimitError('Too many redirects: exceeded limit of 5');
    } finally { this.#active.delete(owner); }
  }
  close(): void {
    this.#closed = true;
    for (const controller of this.#active) controller.abort(new Error('HTTP client closed'));
  }
}
