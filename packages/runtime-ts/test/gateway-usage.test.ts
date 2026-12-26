import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatewayUsageLedger } from '../src/gateway/usage-ledger.ts';
import { SqliteDriver } from '../src/session/sqlite.ts';
import type { SqlRow } from '../src/session/sqlite.ts';
const root = fileURLToPath(new URL('../../../', import.meta.url));
function reference(path: string, timezone: string, details: boolean, now: number) { const result = spawnSync(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-usage-reference.py', import.meta.url))], { cwd: root, env: { PATH: '', HOME: '/tmp', PYTHONPATH: root }, input: JSON.stringify({ path, timezone, details, now }), encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); }
test('source-compatible usage schema and worker aggregation match actual Python across timezone/DST, mixed/null usage and provider/model revisions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-usage-projection-')), path = join(directory, 'llm_usage.sqlite3'), ledger = await GatewayUsageLedger.open(path), database = await SqliteDriver.open(path, { wal: true }), now = Date.parse('2026-03-09T08:00:00Z');
  const rows: SqlRow[] = ['2026-02-06T23:00:00Z', '2026-02-08T23:30:00Z', '2026-03-07T05:00:00Z', '2026-03-08T04:30:00Z', '2026-03-08T07:30:00Z', '2026-03-09T23:30:00Z', '2026-03-10T01:00:00Z'].map((time, index) => ({ started_at_ms: Date.parse(time), duration_ms: 100 + index, provider: index % 2 ? 'synthetic-é雪😀' : 'synthetic-A', model: 'model-' + index % 3, source: ['user', 'api', 'cron', 'dream', 'system'][index % 5], stream: 1, finish_reason: index === 4 ? 'error' : 'stop', input_tokens: index === 4 ? null : 10 + index, output_tokens: index === 4 ? null : 5, total_tokens: index === 4 ? null : 15 + index, cache_read_tokens: index % 2 ? 3 : null, cache_write_tokens: index % 3 ? 2 : null, reported_tokens: index === 3 ? 0 : 15 + index, estimated_tokens: index === 3 ? 15 + index : 0, generation_ms: 33, measured_output_tokens: 5, ttft_ms: 7, timed_requests: 1, error_status_code: index === 4 ? 503 : null, error_kind: index === 4 ? 'server_error' : null }));
  rows.push({ ...rows[4], finish_reason: 'stop', input_tokens: 10, output_tokens: 2, total_tokens: 12, reported_tokens: 12, estimated_tokens: 0 });
  try {
    await database.write(async transaction => { for (const row of rows) { const names = Object.keys(row); await transaction.run('INSERT INTO llm_calls (' + names.join(',') + ') VALUES (' + names.map(() => '?').join(',') + ')', Object.values(row)); } });
    for (const timezone of ['UTC', 'Asia/Shanghai', 'America/New_York']) for (const details of [false, true]) assert.deepEqual(await ledger.payload(timezone, details, undefined, now), reference(path, timezone, details, now));
    const before = await ledger.payload('UTC', true, undefined, now); await database.write(transaction => transaction.run('UPDATE llm_calls SET total_tokens=total_tokens+10 WHERE id=4')); const after = await ledger.payload('UTC', true, undefined, now); assert.notEqual(after.revision, before.revision); assert.deepEqual(after, reference(path, 'UTC', true, now)); assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally { await database.close(); await ledger.close(); await rm(directory, { recursive: true, force: true }); }
});
test('per-attempt usage wrapper measures streamed output and drains cancellation without persisting request/response/error text', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-usage-attempt-')), path = join(directory, 'llm_usage.sqlite3'), ledger = await GatewayUsageLedger.open(path);
  try {
    const { chatUsage } = await import('../src/provider/values.ts'), request = { model: 'synthetic-counted-model', messages: [{ role: 'user', content: 'SYNTH_NEVER_STORE_REQUEST' }] };
    let finish = ' EOS '; const observed = ledger.model('synthetic-counted-provider', { async chatStream(_request, callbacks, signal) { await callbacks?.onContentDelta?.('SYNTH_NEVER_STORE_RESPONSE', signal!); await new Promise(resolve => setTimeout(resolve, 15)); await callbacks?.onContentDelta?.(' tail', signal!); return { content: 'SYNTH_NEVER_STORE_RESPONSE tail', reasoning_content: null, tool_calls: [], finish_reason: finish, error_kind: ' SYNTH_NEVER_STORE_CLASS ', usage: chatUsage({ usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 } }) }; } }); await observed.chatStream(request, {}, new AbortController().signal); finish = ' STOP '; await observed.chatStream(request, {}, new AbortController().signal);
    const controller = new AbortController(), cancelled = ledger.model('synthetic-cancelled-provider', { async chatStream() { controller.abort(); throw new Error('SYNTH_NEVER_STORE_ERROR'); } }); await assert.rejects(cancelled.chatStream(request, {}, controller.signal), /SYNTH_NEVER_STORE_ERROR/);
    const database = await SqliteDriver.open(path); try { const rows = await database.read(transaction => transaction.all('SELECT * FROM llm_calls ORDER BY id')); assert.equal(rows.length, 3); assert.equal(rows[0].finish_reason, 'other'); assert.equal(rows[0].error_kind, 'other'); assert.equal(rows[1].finish_reason, 'stop'); assert.ok(Number(rows[0].generation_ms) >= 10); assert.equal(rows[0].measured_output_tokens, 6); assert.equal(rows[0].timed_requests, 1); assert.equal(rows[2].finish_reason, 'cancelled'); assert.equal(rows[2].total_tokens, null); assert.doesNotMatch(JSON.stringify(rows), /SYNTH_NEVER_STORE/); const payload = await ledger.payload('UTC', true); const providers = payload.providers_30d as import('@nanobot/runtime').ConfigObject[]; assert.equal(providers.find(row => row.provider === 'synthetic-cancelled-provider')!.reported_requests, 0); } finally { await database.close(); }
  } finally { await ledger.close(); await rm(directory, { recursive: true, force: true }); }
});
