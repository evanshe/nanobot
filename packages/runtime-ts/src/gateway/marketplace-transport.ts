import { ScopedHttpClient } from '../execution/http.ts';
import type { HttpGetResult } from '../execution/http.ts';
import { OutboundNetworkPolicy } from '../security/network.ts';
import { GatewayReadError } from './reads.ts';
/** Only the installed marketplace's fixed metadata origins and its validated archive redirect may be read. */
export class MarketplaceTransport {
  readonly #client: ScopedHttpClient; readonly #origin?: string; readonly #pending = new Set<Promise<HttpGetResult>>();
  constructor(options: { allowedOrigins?: readonly string[]; testOrigin?: string; allowedCidrs?: readonly string[] } = {}) { this.#client = new ScopedHttpClient(new OutboundNetworkPolicy({ allowedCidrs: options.allowedCidrs, allowedOrigins: options.allowedOrigins })); if (options.testOrigin !== undefined) { const url = new URL(options.testOrigin); if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new TypeError('marketplace fixture origin must be explicit HTTP loopback'); this.#origin = url.origin; } }
  get(raw: string, options: { signal?: AbortSignal; archive?: boolean; redirect?: boolean; maxBytes?: number } = {}): Promise<HttpGetResult> {
    const url = new URL(raw), known = ['skills.sh', 'www.skills.sh', 'api.skillhub.cn'].includes(url.hostname), archive = options.archive && url.hostname.endsWith('.myqcloud.com'); if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443' || !known && !archive) throw new GatewayReadError(502, 'marketplace URL is outside its approved service boundary');
    const task = this.#client.get(this.#origin ? this.#origin + '/marketplace/' + encodeURIComponent(url.href) : url.href, { signal: options.signal, allowLoopback: !!this.#origin, followRedirects: false, rejectOversizedContentLength: options.archive === true, skipBodyForStatus: options.redirect ? [301, 302, 303, 307, 308] : undefined, timeoutMs: url.hostname === 'api.skillhub.cn' || options.archive ? 30000 : 10000, maxBytes: options.maxBytes ?? 4 * 1024 * 1024, headers: { 'Accept-Encoding': 'identity', ...(options.archive ? { Accept: 'application/zip,application/octet-stream' } : {}) } }); this.#pending.add(task); void task.finally(() => this.#pending.delete(task)).catch(() => {}); return task;
  }
  async close(): Promise<void> { this.#client.close(); await Promise.allSettled([...this.#pending]); }
}
