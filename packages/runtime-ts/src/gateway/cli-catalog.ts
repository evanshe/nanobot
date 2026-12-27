import type { GatewayInstallation } from './installation.ts';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { ScopedHttpClient } from '../execution/http.ts';
import { OutboundNetworkPolicy } from '../security/network.ts';
import { atomicPrivateWrite } from '../session/files.ts';
import { GatewayConfiguration } from './configuration.ts';
import { settingsCliApps } from './settings-cli.ts';
import { readInstanceJson } from './settings-local-json.ts';
import metadata from './settings-cli-brands.json' with { type: 'json' };

export type GatewayCliCatalogOptions = { allowedOrigins?: readonly string[]; sources: readonly string[] };
const defaults = metadata.catalog_sources.map(source => source[1] as string);
/** Source URLs are installation-owned; request/query/config values never select an HTTP destination. */
class CatalogPolicy extends OutboundNetworkPolicy {
  readonly #origins: ReadonlySet<string>;
  constructor(urls: readonly string[], allowedOrigins?: readonly string[]) { super({ allowedOrigins }); this.#origins = new Set(urls.map(raw => new URL(raw).origin)); }
  override resolveTarget(input: string, options: { allowLoopback?: boolean; signal?: AbortSignal } = {}) {
    const url = new URL(input);
    if (!this.#origins.has(url.origin) || url.username || url.password || url.hash) throw new Error('CLI catalogue redirect exceeds its approved metadata origins');
    return super.resolveTarget(input, { ...options, allowLoopback: url.protocol === 'http:' });
  }
}
/** One instance-owned, throttled read-only metadata fetch; never invokes package managers or apps. */
export class GatewayCliCatalog {
  readonly #installation?: GatewayInstallation; readonly #configuration: GatewayConfiguration; readonly #sources: readonly string[]; readonly #http: ScopedHttpClient;
  #active: Promise<void> | undefined; #lastStarted = -Infinity; #closed = false;
  constructor(configuration: GatewayConfiguration, options: GatewayCliCatalogOptions & { installation?: GatewayInstallation }) {
    if (options.sources.length !== defaults.length) throw new TypeError('all three CLI metadata sources are required');
    const sources = options.sources.map((raw, index) => { const url = new URL(raw); if (raw !== defaults[index] && (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash)) throw new TypeError('CLI metadata requires its installed URL or an explicit loopback fixture'); return url.href; });
    this.#installation = options.installation; this.#configuration = configuration; this.#sources = Object.freeze(sources); this.#http = new ScopedHttpClient(new CatalogPolicy(sources, options.allowedOrigins));
  }
  read(query: URLSearchParams): Promise<ConfigObject> {
    if (this.#closed) throw new Error('CLI catalogue is closed'); const captured = new URLSearchParams(query);
    return this.#configuration.run(config => settingsCliApps(config, captured, this.#configuration.environment, { installation: this.#installation, refresh: () => this.#start() }));
  }
  #start(): boolean {
    if (this.#closed) return false; if (this.#active) return true;
    if (performance.now() - this.#lastStarted < 60_000) return false;
    this.#lastStarted = performance.now(); const task = this.#refresh(); this.#active = task;
    void task.then(() => { if (this.#active === task) this.#active = undefined; }, () => { if (this.#active === task) this.#active = undefined; }); return true;
  }
  async #refresh(): Promise<void> {
    for (const [index, source] of metadata.catalog_sources.entries()) {
      if (this.#closed) return;
      const name = source[0] as string, filename = name + '_registry_cache.json', required = source[3] === true;
      const saved = await this.#configuration.run(async config => { const path = join(config.runtimeDataDir, 'cli-apps', filename); await this.#configuration.authorizeStorage(path); return { root: config.runtimeDataDir, previous: await readInstanceJson(config, ['cli-apps', filename]) }; });
      try {
        const response = await this.#http.get(this.#sources[index], { maxBytes: 1024 * 1024, timeoutMs: 15_000, headers: { 'User-Agent': 'nanobot-cli-catalog', 'Accept-Encoding': 'identity' } });
        if (response.status < 200 || response.status >= 300) throw new Error('CLI metadata request failed');
        const data: unknown = JSON.parse(response.body.toString()); if (!object(data) || data.clis !== undefined && (!Array.isArray(data.clis) || data.clis.length > 2000)) throw new Error('CLI metadata response is invalid');
        await this.#configuration.run(async config => { if (this.#closed) return; if (config.runtimeDataDir !== saved.root) throw new Error('CLI metadata instance changed'); const directory = join(config.runtimeDataDir, 'cli-apps'), path = join(directory, filename); await this.#configuration.authorizeStorage(path); await mkdir(directory, { recursive: true, mode: 0o700 }); await this.#configuration.authorizeStorage(path); await atomicPrivateWrite(path, JSON.stringify({ _cached_at: Date.now() / 1000, data }) + '\n'); });
      } catch (error) { if (required && !saved.previous) throw error; }
    }
  }
  async close(): Promise<void> { this.#closed = true; this.#http.close(); await Promise.allSettled(this.#active ? [this.#active] : []); }
}
