import { spawn } from 'node:child_process';
import type { Writable } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

export interface ProcessResult { code: number | null; signal: NodeJS.Signals | null; stdout: Buffer; stderr: Buffer }
export interface ProcessOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  input?: string | Buffer;
  keepStdinOpen?: boolean;
  onStart?: (stdin: Writable) => void;
  onStdout?: (chunk: Buffer) => void;
  retainOutput?: boolean;
}
/** Owns POSIX process groups until both root and captured streams have settled. */
export class ProcessSupervisor {
  readonly #running = new Map<ChildProcessWithoutNullStreams, () => void>();
  readonly #work = new Set<Promise<ProcessResult>>();
  #closed = false;
  run(argv: readonly string[], options: ProcessOptions): Promise<ProcessResult> {
    if (this.#closed) return Promise.reject(new Error('Process supervisor is closed'));
    // A detached process alone does not own descendants on Windows. Do not silently
    // widen that boundary before the native Job Object owner has been ported.
    if (process.platform === 'win32') return Promise.reject(new Error('Windows process-tree execution is not enabled'));
    if (!argv.length || !argv[0]) return Promise.reject(new TypeError('Missing executable'));
    const maxBytes = options.maxOutputBytes ?? 1024 * 1024;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0))) return Promise.reject(new RangeError('Invalid process budget'));
    try { options.signal?.throwIfAborted(); } catch (error) { return Promise.reject(error); }
    const work = new Promise<ProcessResult>((resolve, reject) => {
      const child = spawn(argv[0], argv.slice(1), { cwd: options.cwd, env: options.env ?? process.env, detached: true, stdio: 'pipe' });
      let failure: unknown;
      let size = 0;
      const stdout: Buffer[] = [], stderr: Buffer[] = [];
      const killTree = () => {
        if (!child.pid) return;
        try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure ??= error; }
      };
      const stop = (reason: unknown) => { failure ??= reason; killTree(); };
      const abort = () => stop(options.signal!.reason);
      const shutdown = () => stop(new Error('Process supervisor closed'));
      this.#running.set(child, shutdown);
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => stop(new Error('Process runtime exceeded')), options.timeoutMs);
      const capture = (chunks: Buffer[], callback?: (chunk: Buffer) => void) => (data: Buffer) => {
        const available = Math.max(0, maxBytes - size);
        if (options.retainOutput !== false) chunks.push(data.subarray(0, available)); size += data.length;
        if (size > maxBytes) { stop(new Error('Process output exceeds byte budget')); return; }
        try { callback?.(data); } catch (error) { stop(error); }
      };
      child.stdout.on('data', capture(stdout, options.onStdout)); child.stderr.on('data', capture(stderr));
      child.once('error', error => { failure ??= error; killTree(); });
      // Descendants may retain the root's pipe descriptors after it exits.
      child.once('exit', killTree);
      child.once('close', (code, signal) => {
        killTree();
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        this.#running.delete(child);
        if (failure !== undefined) reject(failure);
        else resolve({ code, signal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
      });
      child.stdin.on('error', error => { if ((error as NodeJS.ErrnoException).code !== 'EPIPE') stop(error); });
      try { options.onStart?.(child.stdin); } catch (error) { stop(error); }
      if (!options.keepStdinOpen) child.stdin.end(options.input);
    });
    this.#work.add(work);
    void work.then(() => this.#work.delete(work), () => this.#work.delete(work));
    return work;
  }
  async close(): Promise<void> {
    this.#closed = true;
    for (const stop of this.#running.values()) stop();
    await Promise.allSettled([...this.#work]);
  }
}
