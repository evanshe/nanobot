import { request as httpRequest } from 'node:http';
import type { Agent } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { normalizeProxy } from '../config/normalize.ts';
import { ChatTransportError } from './errors.ts';

export function providerProxyAddress(value: unknown, loopback = false): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.includes('${')) throw new TypeError('An explicit provider proxy URL is required');
  const proxy = normalizeProxy(value);
  if (typeof proxy !== 'string') throw new TypeError('An explicit provider proxy URL is required');
  const url = new URL(proxy);
  if (loopback && !['127.0.0.1', '[::1]'].includes(url.hostname)) throw new TypeError('Synthetic provider proxies must use loopback');
  return url.href.replace(/\/$/u, '');
}

type ProxyRequest = { method: 'GET' | 'POST'; headers: Headers; signal: AbortSignal; body?: string | URLSearchParams };

/** A provider-only route through one explicitly authorized proxy URI. */
export class ProviderProxy {
  readonly #ordinary: Agent;
  readonly #secure: Agent;
  constructor(address: string) {
    const proxy = new URL(address), options = { keepAlive: true, maxSockets: 16 };
    if (proxy.protocol === 'socks5:' || proxy.protocol === 'socks5h:') {
      this.#ordinary = this.#secure = new SocksProxyAgent(proxy, options);
    } else if (proxy.protocol === 'http:' || proxy.protocol === 'https:') {
      this.#ordinary = new HttpProxyAgent(proxy, options);
      this.#secure = new HttpsProxyAgent(proxy, options);
    } else {
      throw new TypeError('Invalid provider proxy protocol');
    }
  }

  agent(protocol: string): Agent {
    return protocol === 'https:' || protocol === 'wss:' ? this.#secure : this.#ordinary;
  }

  async fetch(url: URL, options: ProxyRequest): Promise<Response> {
    options.signal.throwIfAborted();
    const headers = new Headers(options.headers);
    const body = options.body?.toString();
    if (options.body instanceof URLSearchParams && !headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    if (body !== undefined) headers.set('content-length', String(Buffer.byteLength(body)));
    headers.set('accept-encoding', 'identity');
    return new Promise((resolve, reject) => {
      const failure = () => options.signal.aborted ? options.signal.reason : new ChatTransportError('Provider proxy request failed.', { kind: 'connection' });
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const request = send(url, { method: options.method, headers: Object.fromEntries(headers), agent: this.agent(url.protocol), signal: options.signal }, incoming => {
        try {
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(incoming.headers)) {
            if (Array.isArray(value)) for (const entry of value) responseHeaders.append(key, entry);
            else if (value !== undefined) responseHeaders.set(key, value);
          }
          const status = incoming.statusCode ?? 502;
          if ([204, 205, 304].includes(status)) {
            incoming.resume();
            resolve(new Response(null, { status, headers: responseHeaders }));
            return;
          }
          const encoding = responseHeaders.get('content-encoding');
          const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress() : encoding === 'deflate' ? createInflate() : undefined;
          if (decoder) {
            incoming.once('error', error => decoder.destroy(error));
            decoder.once('close', () => { if (!incoming.complete) incoming.destroy(); });
            responseHeaders.delete('content-encoding');
            responseHeaders.delete('content-length');
          }
          const stream = Readable.toWeb(decoder ? incoming.pipe(decoder) : incoming);
          resolve(new Response(stream as ReadableStream<Uint8Array>, { status, headers: responseHeaders }));
        } catch {
          incoming.destroy();
          reject(failure());
        }
      });
      request.once('error', () => reject(failure()));
      request.end(body);
    });
  }

  close(): void {
    this.#ordinary.destroy();
    if (this.#secure !== this.#ordinary) this.#secure.destroy();
  }
}
