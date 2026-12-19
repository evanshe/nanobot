import { loadConfig } from '../config/index.ts';
import type { Configuration, ConfigOptions } from '../config/index.ts';
/** One config-scoped FIFO shared by settings/skill owners; no live-runtime activation. */
export class GatewayConfiguration {
  readonly #path: string; readonly #options: ConfigOptions; #tail: Promise<unknown> = Promise.resolve();
  readonly environment: Readonly<Record<string, string | undefined>>;
  constructor(path: string, options: ConfigOptions = {}) { this.#path = path; this.environment = Object.freeze({ ...options.env }); this.#options = { ...options, env: { ...this.environment } }; }
  run<T>(operation: (config: Configuration) => T | Promise<T>): Promise<T> {
    const task = this.#tail.catch(() => {}).then(async () => operation(await loadConfig(this.#path, this.#options))); this.#tail = task; return task;
  }
  async drain(): Promise<void> { await Promise.allSettled([this.#tail]); }
}
