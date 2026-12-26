import { loadConfig } from '../config/index.ts';
import type { Configuration, ConfigOptions } from '../config/index.ts';
/** One config-scoped FIFO shared by settings/skill owners; no live-runtime activation. */
export class GatewayConfiguration {
  readonly #authorizeStorage?: (path: string) => Promise<void>; readonly #path: string; readonly #options: ConfigOptions; #tail: Promise<unknown> = Promise.resolve();
  readonly environment: Readonly<Record<string, string | undefined>>;
  constructor(path: string, options: ConfigOptions = {}, authorizeStorage?: (path: string) => Promise<void>) { this.#authorizeStorage = authorizeStorage; this.#path = path; this.environment = Object.freeze({ ...options.env }); this.#options = { ...options, env: { ...this.environment } }; }
  authorizeStorage(path: string): Promise<void> { return this.#authorizeStorage?.(path) ?? Promise.resolve(); }
  run<T>(operation: (config: Configuration) => T | Promise<T>): Promise<T> {
    const task = this.#tail.catch(() => {}).then(async () => { await this.authorizeStorage(this.#path); const config = await loadConfig(this.#path, this.#options); await this.authorizeStorage(this.#path); return operation(config); }); this.#tail = task; return task;
  }
  async drain(): Promise<void> { await Promise.allSettled([this.#tail]); }
}
