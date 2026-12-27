import { privateWorkerEnvironment } from './private-environment.ts';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { canonicalStoragePath } from '../session/location.ts';
import { GatewayReadError } from './reads.ts';

const operations = new Set(['snapshot', 'health', 'discover', 'pair_start', 'pair_preview', 'pair_finish', 'pair_cancel', 'pair_route', 'inspect', 'pick_file', 'save', 'rename', 'connect', 'disconnect', 'remove', 'fingerprint', 'trust']);
type Pending = { resolve: (value: ConfigObject) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
export type GatewayLocalResourcesOptions = Readonly<{ directory: string; pythonExecutable: string; script: string; gatewayId: string }>;

/** The installed Python local-client owner holds SSH resources; no Python gateway is started. */
export class GatewayLocalResources {
  readonly directory: string;
  readonly #process: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<string, Pending>();
  readonly #exited: Promise<void>;
  #closing: Promise<void> | undefined;
  #closed = false;
  #buffer = '';
  #ready: (() => void) | undefined;
  #failed: ((error: Error) => void) | undefined;

  private constructor(options: GatewayLocalResourcesOptions) {
    this.directory = options.directory;
    this.#process = spawn(options.pythonExecutable, ['-I', '-B', options.script, options.directory, options.gatewayId], { cwd: options.directory, env: privateWorkerEnvironment(options.directory), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.#exited = new Promise(resolve => this.#process.once('close', () => { this.#stop(); resolve(); }));
    this.#process.on('error', () => this.#stop());
    this.#process.stdin.on('error', () => this.#stop());
    this.#process.stderr.on('data', () => { /* Subsystem diagnostics never become API responses. */ });
    this.#process.stdout.setEncoding('utf8');
    this.#process.stdout.on('data', (chunk: string) => {
      this.#buffer += chunk;
      if (Buffer.byteLength(this.#buffer) > 2 * 1024 * 1024) { this.#stop(); this.#terminate(); return; }
      let end: number;
      while ((end = this.#buffer.indexOf('\n')) !== -1) {
        const line = this.#buffer.slice(0, end); this.#buffer = this.#buffer.slice(end + 1);
        let frame: unknown; try { frame = JSON.parse(line); } catch { this.#stop(); this.#terminate(); return; }
        if (!object(frame)) { this.#stop(); this.#terminate(); return; }
        if (frame.ready === true && frame.schema_version === 1) { this.#ready?.(); this.#ready = undefined; continue; }
        if (typeof frame.id !== 'string') { this.#stop(); this.#terminate(); return; }
        const request = this.#pending.get(frame.id); if (!request) continue;
        this.#pending.delete(frame.id); clearTimeout(request.timer);
        if (frame.ok === true && object(frame.result)) request.resolve(frame.result);
        else request.reject(new GatewayReadError([400, 403, 500].includes(Number(frame.status)) ? Number(frame.status) : 503, typeof frame.error === 'string' && /^[a-z0-9_]{1,100}$/.test(frame.error) ? frame.error : 'local_resource_unavailable'));
      }
    });
  }

  static async open(options: GatewayLocalResourcesOptions): Promise<GatewayLocalResources> {
    for (const path of [options.directory, options.pythonExecutable, options.script]) if (!isAbsolute(path) || path.includes('\0')) throw new TypeError('explicit local resource paths required');
    if (await canonicalStoragePath(options.directory) !== options.directory) throw new GatewayReadError(403, 'local_resource_alias_denied');
    await mkdir(options.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(options.directory);
    // The resource owner checks its real Windows ACL before announcing readiness.
    if (!info.isDirectory() || process.platform !== 'win32' && info.mode & 0o077) throw new GatewayReadError(403, 'local_resource_scope_invalid');
    const owner = new GatewayLocalResources(options);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new GatewayReadError(503, 'local_resource_startup_timeout')), 10000);
        owner.#ready = () => { clearTimeout(timer); resolve(); }; owner.#failed = error => { clearTimeout(timer); reject(error); };
      });
      owner.#failed = undefined; return owner;
    } catch (error) { await owner.close(); throw error; }
  }

  bindGateway(gatewayId: string): Promise<ConfigObject> { return this.#request('bind_gateway', { gateway_id: gatewayId }); }
  call(operation: string, payload: ConfigObject = {}): Promise<ConfigObject> {
    if (!operations.has(operation)) return Promise.reject(new GatewayReadError(400, 'unknown_local_resource_action'));
    return this.#request(operation, payload);
  }
  #request(operation: string, payload: ConfigObject): Promise<ConfigObject> {
    if (this.#closed) return Promise.reject(new GatewayReadError(503, 'local_resource_unavailable'));
    if (this.#pending.size >= 32) return Promise.reject(new GatewayReadError(429, 'local_resource_busy'));
    const id = randomUUID(), line = JSON.stringify({ id, operation, payload }) + '\n';
    if (Buffer.byteLength(line) > 1024 * 1024) return Promise.reject(new GatewayReadError(413, 'local_resource_request_too_large'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new GatewayReadError(504, 'local_resource_timeout')); }, 45000);
      this.#pending.set(id, { resolve, reject, timer });
      this.#process.stdin.write(line, error => { if (error) this.#stop(); });
    });
  }

  #stop(): void {
    this.#closed = true; const error = new GatewayReadError(503, 'local_resource_unavailable'); this.#failed?.(error); this.#failed = undefined;
    for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(error); } this.#pending.clear();
  }
  #terminate(): void { if (this.#process.pid) { try { process.kill(process.platform === 'win32' ? this.#process.pid : -this.#process.pid, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; } } }
  close(): Promise<void> {
    this.#closing ??= (async () => {
      this.#stop(); if (this.#process.exitCode === null && this.#process.signalCode === null) this.#process.stdin.end(JSON.stringify({ operation: 'close' }) + '\n');
      const timer = setTimeout(() => this.#terminate(), 5000); try { await this.#exited; } finally { clearTimeout(timer); }
    })(); return this.#closing;
  }
}
