import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import type { SqlRow } from '../session/sqlite.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import contract from './usage-contract.json' with { type: 'json' };
const fields = [...contract.usage_fields, ...contract.request_fields, 'duration_ms'];
const empty = (): Record<string, number> => Object.fromEntries(fields.map(key => [key, 0]));
const binary = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
function canonical(value: Json): string {
  const quote = (value: string) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  if (Array.isArray(value)) return '[' + value.map(canonical).join(', ') + ']';
  if (value !== null && typeof value === 'object') return '{' + Object.keys(value).sort(binary).map(key => quote(key) + ': ' + canonical(value[key])).join(', ') + '}';
  return typeof value === 'string' ? quote(value) : JSON.stringify(value);
}
/** Chart aggregation is off the gateway event loop; only scalar ledger rows cross this boundary. */
export function aggregateGatewayUsage(rows: readonly SqlRow[], timezone: string, details: boolean, now: number): ConfigObject {
  let formatter: Intl.DateTimeFormat; try { formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }); } catch { formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }); }
  const day = (value: number) => { const parts = formatter.formatToParts(value), get = (name: string) => parts.find(part => part.type === name)!.value; return get('year') + '-' + get('month') + '-' + get('day'); }, today = day(now), start = new Date(Date.parse(today + 'T00:00:00Z') - 29 * 86400000).toISOString().slice(0, 10);
  const daily = new Map<string, Map<string, Record<string, number>>>(), providers = new Map<string, { provider: string; model: string; values: Record<string, number> }>(), models = new Map<string, { date: string; provider: string; model: string; values: Record<string, number> }>();
  const add = (target: Record<string, number>, row: SqlRow) => {
    for (const key of contract.usage_fields) if (!['cache_read_observed_input_tokens', 'cache_write_observed_input_tokens', 'cache_miss_tokens', 'cache_unknown_tokens'].includes(key)) target[key] += Number(row[key] ?? 0);
    const input = Number(row.input_tokens ?? 0), read = Number(row.cache_read_tokens ?? 0), write = Number(row.cache_write_tokens ?? 0); if (row.input_tokens !== null) { if (row.cache_read_tokens !== null) { target.cache_read_observed_input_tokens += input; target.cache_miss_tokens += input - read - write; } else target.cache_unknown_tokens += input - write; if (row.cache_write_tokens !== null) target.cache_write_observed_input_tokens += input; }
    target.requests++; target[['error', 'cancelled'].includes(String(row.finish_reason)) ? 'failed_requests' : 'successful_requests']++; if (row.total_tokens !== null && !(Number(row.estimated_tokens ?? 0) > 0 && Number(row.reported_tokens ?? 0) === 0)) target.reported_requests++; if (Number(row.estimated_tokens ?? 0) > 0 && Number(row.reported_tokens ?? 0) === 0) target.estimated_requests++; target.duration_ms += Number(row.duration_ms ?? 0);
  };
  const normalize = (value: Record<string, number>) => { for (const [key, count] of Object.entries(value)) { if (!Number.isSafeInteger(count)) throw new Error('usage counters exceed their supported range'); value[key] = Math.max(0, count); } return value; };
  for (const row of rows) {
    const date = day(Number(row.started_at_ms)); if (date < start || date > today) continue; const source = String(row.source), bySource = daily.get(date) ?? new Map<string, Record<string, number>>(); daily.set(date, bySource); const total = bySource.get(source) ?? empty(); bySource.set(source, total); add(total, row);
    if (details) { const provider = String(row.provider), model = String(row.model), key = JSON.stringify([provider, model]), aggregate = providers.get(key) ?? { provider, model, values: empty() }; providers.set(key, aggregate); add(aggregate.values, row); const dailyKey = JSON.stringify([date, provider, model]), perDay = models.get(dailyKey) ?? { date, provider, model, values: empty() }; models.set(dailyKey, perDay); add(perDay.values, row); }
  }
  const days = [...daily].sort(([a], [b]) => binary(a, b)).map(([date, sourceRows]) => { const total = empty(), sources: ConfigObject = {}; for (const [source, raw] of [...sourceRows].sort(([a], [b]) => binary(a, b))) { const values = normalize(raw); sources[source] = values; for (const key of fields) total[key] += values[key]; } return { date, ...normalize(total), sources }; });
  const payload: ConfigObject = { days, range_start: start, range_end: today };
  if (details) {
    payload.providers_30d = [...providers.values()].map(row => ({ ...row, values: normalize(row.values) })).sort((a, b) => b.values.total_tokens - a.values.total_tokens || binary(a.provider, b.provider) || binary(a.model, b.model)).map(row => ({ provider: row.provider, model: row.model, ...row.values })).slice(0, 50);
    payload.model_days_30d = [...models.values()].filter(row => row.values.total_tokens > 0).sort((a, b) => binary(a.date, b.date) || binary(a.provider, b.provider) || binary(a.model, b.model)).map(row => ({ date: row.date, provider: row.provider, model: row.model, ...Object.fromEntries(['total_tokens', 'measured_output_tokens', 'generation_ms', 'ttft_ms', 'timed_requests', 'cache_read_tokens', 'cache_read_observed_input_tokens'].map(key => [key, normalize(row.values)[key]])) }));
  }
  return { ...payload, revision: createHash('sha256').update(canonical(payload)).digest('hex') };
}
parentPort?.on('message', (request: { rows: SqlRow[]; timezone: string; details: boolean; now: number }) => { try { parentPort!.postMessage({ result: aggregateGatewayUsage(request.rows, request.timezone, request.details, request.now) }); } catch { parentPort!.postMessage({ error: 'usage aggregation failed' }); } });
