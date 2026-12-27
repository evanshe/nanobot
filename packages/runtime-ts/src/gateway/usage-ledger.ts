import { stripPythonWhitespace } from '../python-text.ts';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { SqliteDriver } from '../session/sqlite.ts';
import type { SqlValue } from '../session/sqlite.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { object } from '../config/decoder.ts';
import type { AgentModel } from '../agent/runner.ts';
import { estimateAgentPromptBytes, estimateAgentMessageBytes } from '../agent/requests.ts';
import type { ChatRequest, ChatResponse, ChatCallbacks } from '../provider/chat.ts';
import contract from './usage-contract.json' with { type: 'json' };
type Call = { started: number; duration: number; provider: string; model: string; source: 'user' | 'api' | 'cron' | 'dream' | 'system'; response: ChatResponse; request: ChatRequest; startedMonotonic?: number; firstOutputAt?: number; lastOutputAt?: number };
const columns = ['started_at_ms', 'duration_ms', 'provider', 'model', 'source', 'stream', 'finish_reason', 'input_tokens', 'output_tokens', 'total_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reported_tokens', 'estimated_tokens', 'generation_ms', 'measured_output_tokens', 'ttft_ms', 'timed_requests', 'error_status_code', 'error_kind'];
/** Owned source-compatible scalar usage DB; no transcript, response, tool payload or secret is stored. */
export class GatewayUsageLedger {
  readonly #database: SqliteDriver; readonly #worker: Worker; #tail: Promise<unknown> = Promise.resolve(); #closing = false; #closed?: Promise<void>; #workerFailure?: Error; #lastPruneDay = -1; #writes = 0;
  private constructor(database: SqliteDriver) { this.#database = database; this.#worker = new Worker(new URL('./usage-aggregation.ts', import.meta.url)); this.#worker.on('error', error => { this.#workerFailure = error; }); this.#worker.on('exit', () => { this.#workerFailure ??= new Error('usage worker stopped'); }); }
  static async open(path: string): Promise<GatewayUsageLedger> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 }); for (const file of [path, path + '-wal', path + '-shm']) try { const info = await lstat(file); if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) throw new Error('usage database must be a private regular file'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const database = await SqliteDriver.open(path, { busyTimeoutMs: 250, wal: true });
    try { await database.write(async transaction => { const version = Number((await transaction.all('PRAGMA user_version'))[0].user_version); if (version !== 0 && version !== 1) throw new Error('unsupported usage schema'); for (const statement of contract.schema) await transaction.exec(statement.replace(/^CREATE (TABLE|INDEX) /, 'CREATE $1 IF NOT EXISTS ')); await transaction.exec('PRAGMA user_version=1'); }); await chmod(path, 0o600); return new GatewayUsageLedger(database); } catch (error) { await database.close(); throw error; }
  }
  #serial<T>(task: () => Promise<T>): Promise<T> { if (this.#closing) return Promise.reject(new Error('usage ledger is closing')); const result = this.#tail.catch(() => {}).then(task); this.#tail = result; return result; }
  record(call: Call): Promise<void> { return this.#serial(async () => {
    const response = call.response, finish = stripPythonWhitespace(response.finish_reason).toLowerCase(), errorKind = typeof response.error_kind === 'string' ? stripPythonWhitespace(response.error_kind).toLowerCase() : '', reported = response.usage && response.usage.total_tokens > 0 ? response.usage : null, failed = ['error', 'cancelled'].includes(response.finish_reason), input = reported?.input_tokens ?? (failed ? 0 : estimateAgentPromptBytes(call.request.messages, call.request.tools)), output = reported?.output_tokens ?? (failed ? 0 : estimateAgentMessageBytes({ role: 'assistant', content: response.content ?? '', ...(response.reasoning_content ? { reasoning_content: response.reasoning_content } : {}), ...(response.tool_calls.length ? { tool_calls: response.tool_calls.map(item => ({ id: item.id, type: 'function', function: { name: item.name, arguments: item.arguments } })) } : {}) })), total = reported?.total_tokens ?? input + output;
    const values: SqlValue[] = [call.started, call.duration, [...call.provider].slice(0, 120).join(''), [...call.model].slice(0, 240).join(''), call.source, 1, contract.finish_reasons.includes(finish) ? finish : contract.unknown_finish_reason, input, output, total, reported?.cache_read_tokens ?? null, reported?.cache_write_tokens ?? null, reported?.reported_tokens ?? 0, reported?.estimated_tokens ?? total, reported?.generation_ms || (call.firstOutputAt === undefined ? 0 : Math.max(0, Math.floor((call.lastOutputAt ?? call.firstOutputAt) - call.firstOutputAt))), reported?.measured_output_tokens || (call.firstOutputAt === undefined ? 0 : output), reported?.ttft_ms || (call.firstOutputAt === undefined ? 0 : Math.max(0, Math.floor(call.firstOutputAt - (call.startedMonotonic ?? call.started)))), reported?.timed_requests || (call.firstOutputAt === undefined ? 0 : 1), Number.isSafeInteger(response.error_status_code) && response.error_status_code! >= 100 && response.error_status_code! <= 599 ? response.error_status_code! : null, errorKind ? contract.error_kinds.includes(errorKind) ? errorKind : contract.unknown_error_kind : null];
    if (failed && !reported) for (let index = 7; index <= 17; index++) values[index] = null;
    const count = response.request_count ?? response.usage?.request_count ?? 1;
    const preparations = response.successful_preparations ?? 0;
    const insert = 'INSERT INTO llm_calls (' + columns.join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')';
    await this.#database.write(async transaction => {
      if (Number.isSafeInteger(count) && count > 1) {
        // Preserve Python-readable per-attempt counts. Tokens and timing are
        // recorded once on the terminal row because the provider reports them jointly.
        const additional = [values[0], 0, ...values.slice(2, 6), 'error', ...values.slice(7).map(() => null)];
        for (let attempt = 1; attempt < count; attempt++) {
          additional[6] = attempt <= preparations ? 'stop' : 'error';
          await transaction.run(insert, additional);
        }
      }
      await transaction.run(insert, values);
      const day = Math.floor(Date.now() / 86400000); if (day !== this.#lastPruneDay || ++this.#writes >= 1024) { await transaction.run('DELETE FROM llm_calls WHERE started_at_ms < ?', [Date.now() - 400 * 86400000]); await transaction.run('DELETE FROM llm_calls WHERE id <= COALESCE((SELECT id FROM llm_calls ORDER BY id DESC LIMIT 1 OFFSET 100000),-1)'); this.#lastPruneDay = day; this.#writes = 0; } });
  }); }
  model(provider: string, model: AgentModel, source: Call['source'] = 'user'): AgentModel { return { chatStream: async (request: ChatRequest, callbacks?: ChatCallbacks, signal?: AbortSignal) => {
    const started = Date.now(), startedMonotonic = performance.now(); let response: ChatResponse, firstOutputAt: number | undefined, lastOutputAt: number | undefined; const observed = { ...callbacks, onContentDelta: async (text: string, active: AbortSignal) => { if (text) { firstOutputAt ??= performance.now(); lastOutputAt = performance.now(); } await callbacks?.onContentDelta?.(text, active); }, onThinkingDelta: async (text: string, active: AbortSignal) => { if (text) { firstOutputAt ??= performance.now(); lastOutputAt = performance.now(); } await callbacks?.onThinkingDelta?.(text, active); } };
    try { response = await model.chatStream(request, observed, signal); }
    catch (error) { response = { content: null, reasoning_content: null, tool_calls: [], usage: null, finish_reason: signal?.aborted ? 'cancelled' : 'error', error_kind: signal?.aborted ? 'cancelled' : 'connection' }; await this.record({ started, duration: Math.max(0, Math.floor(performance.now() - startedMonotonic)), provider, model: request.model ?? 'unknown', source, response, request, startedMonotonic, firstOutputAt, lastOutputAt }).catch(() => { console.warn('Could not persist model usage'); }); throw error; }
    await this.record({ started, duration: Math.max(0, Math.floor(performance.now() - startedMonotonic)), provider, model: request.model ?? 'unknown', source, response, request, startedMonotonic, firstOutputAt, lastOutputAt }).catch(() => { console.warn('Could not persist model usage'); }); return response;
  } }; }
  payload(timezone: string, details: boolean, signal?: AbortSignal, now = Date.now()): Promise<ConfigObject> { return this.#serial(async () => {
    signal?.throwIfAborted(); if (this.#workerFailure) throw this.#workerFailure; const rows = await this.#database.read(snapshot => snapshot.all('SELECT * FROM llm_calls WHERE started_at_ms >= ? ORDER BY id LIMIT 100001', [now - 32 * 86400000]), signal); if (rows.length > 100000) throw new Error('usage ledger exceeds the supported row limit');
    const result = await new Promise<ConfigObject>((resolve, reject) => { const cleanup = () => { this.#worker.off('message', message); this.#worker.off('error', error); this.#worker.off('exit', exited); }, error = (error: Error) => { cleanup(); reject(error); }, exited = () => error(new Error('usage worker stopped')), message = (value: unknown) => { cleanup(); if (object(value) && object(value.result)) resolve(value.result); else reject(new Error('usage aggregation failed')); }; this.#worker.once('message', message); this.#worker.once('error', error); this.#worker.once('exit', exited); this.#worker.postMessage({ rows, timezone, details, now }); }); signal?.throwIfAborted(); return result;
  }); }
  close(): Promise<void> { this.#closing = true; this.#closed ??= (async () => { await this.#tail.catch(() => {}); await this.#worker.terminate(); await this.#database.close(); })(); return this.#closed; }
}
