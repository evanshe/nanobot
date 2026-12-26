import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadConfig, startGatewayHttp, GatewayReadError } from '@nanobot/runtime';
import type { ConfigObject, Json } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { GatewayProviderModels } from '../src/gateway/settings-provider-models.ts';
import { settingsCatalog } from '../src/gateway/settings-provider-metadata.ts';
test('advisory provider catalogs match Python while discoveries stay within explicit fixture authority', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-provider-models-')), workspace = join(directory, 'workspace'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(workspace);
  let mode: { status: number; body: Json } = { status: 200, body: null }, calls: { url: string; headers: Record<string, string> }[] = [];
  const server = createServer((req, res) => { const headers: Record<string, string> = { Accept: String(req.headers.accept) }; if (req.headers.authorization) headers.Authorization = req.headers.authorization; if (req.headers['x-api-key']) headers['X-Api-Key'] = String(req.headers['x-api-key']); calls.push({ url: base + String(req.url).replace(/^\/v1/, ''), headers }); res.writeHead(mode.status, { 'Content-Type': 'application/json', Location: 'http://127.0.0.1:1/must-not-follow' }); res.end(JSON.stringify(mode.body)); }); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing fixture address'); const base = `http://127.0.0.1:${address.port}/v1`, environment = { SYNTH_KEY: 'SYNTH_CATALOG_PRIVATE' }, owner = new GatewayProviderModels({ bases: [base], environment });
  const cases: { path: string; provider: string; status: number; body: Json; raw: string }[] = [];
  async function add(provider: string, providers: ConfigObject = {}, body: Json = { data: [{ id: 'synthetic-model', display_name: 'Synthetic model', context_length: 8192, input_modalities: ['text'], max_output_tokens: 2048 }] }, status = 200) { const path = join(directory, `${cases.length}.json`), raw = JSON.stringify({ agents: { defaults: { workspace, timezone: 'UTC', timezoneMode: 'manual' } }, providers }); await writeFile(path, raw); cases.push({ path, provider, status, body, raw }); }
  for (const spec of settingsCatalog.providers) await add(spec.name, { [spec.config_key]: { apiKey: '${SYNTH_KEY}', apiBase: base } });
  await add(''); await add('missing'); await add('openai'); await add('custom');
  await add('Synthetic_Connection', { 'Synthetic-Connection': { apiBase: base, displayName: 'Synthetic connection' } });
  const data: Json[] = [null, 3, false, '', ' trimmed-model ', { name: 'name-model', label: 'Label', owner: 'Owner', context_window: 0, context_length: 17.8, max_output_tokens: true }, { model: 'model-model', description: ' Detail ', organization: ' Org ', context_window: true, max_model_len: 1024 }, { id: 'trimmed-model', display_name: 'Duplicate' }, { id: 'past', shutdown_date: '20000101' }, { id: 'past-week', shutdown_date: '2000-W01' }, { id: 'past-basic-week', shutdown_date: '2000W011' }, { id: 'invalid-week', shutdown_date: '2000-W54' }, { id: 'mixed-week', shutdown_date: '2000W01-1' }, { id: 'empty-fields', display_name: [], label: ' Label ', owned_by: {}, owner: ' Owner ' }, { id: 'future', shutdown_date: '2999-01-01' }, { id: 'invalid-date', shutdown_date: '2020-02-30' }, { id: 'deepseek-v4-pro', effort: { supported_levels: ['low', 'high', 'low'], default_level: 'low' }, input_modalities: [], output_modalities: ['text', ' text ', ''], max_input_tokens: 8000 }];
  for (const body of ([{ data }, data, { wrong: data }] as Json[])) await add('deepseek', { deepseek: { apiBase: base, apiKey: '${SYNTH_KEY}' } }, body);
  for (const status of [401, 403, 429, 500, 302]) await add('openai', { openai: { apiBase: base, apiKey: '${SYNTH_KEY}' } }, { error: 'synthetic' }, status);
  try {
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-provider-models-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ cases, environment })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const expected = JSON.parse(output);
    for (const [index, fixture] of cases.entries()) {
      mode = fixture; calls = []; const config = await loadConfig(fixture.path, { home: directory, userHome: directory, env: environment, timezone: 'UTC' }); let actual: ConfigObject;
      try { const { fetched_at, ...value } = await owner.read(config, new URLSearchParams({ provider: fixture.provider })); assert.equal(typeof fetched_at, 'number'); assert.ok(Number.isFinite(fetched_at)); actual = { status: 200, value, calls }; } catch (error) { if (!(error instanceof GatewayReadError)) throw error; actual = { status: error.status, message: error.message, calls }; }
      assert.deepEqual(actual, expected[index], fixture.provider); assert.equal(await readFile(fixture.path, 'utf8'), fixture.raw); if (actual.status === 200) assert.doesNotMatch(JSON.stringify(actual.value), /SYNTH_CATALOG_PRIVATE/);
    }
    const selected = cases.find(item => item.provider === 'openai' && item.raw.includes('SYNTH_KEY'))!, configuration = new GatewayConfiguration(selected.path, { home: directory, userHome: directory, env: environment, timezone: 'UTC' }), settings = await GatewaySettings.create(configuration, { version: '0.4.2', modelCatalogBases: [base] }), gateway = await startGatewayHttp({ secret: 'synthetic-catalog', version: '0.4.2', settings }); mode = selected;
    try {
      const url = gateway.url + '/api/settings/provider-models?provider=openai'; assert.equal((await fetch(url)).status, 401); assert.equal((await fetch(url, { headers: { Authorization: 'Bearer synthetic-catalog' } })).status, 401); const issued = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-catalog' } })).json() as { api_token: string; token: string }; assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${issued.token}` } })).status, 401); const headers = { Authorization: `Bearer ${issued.api_token}` }, response = await fetch(url, { headers }); assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store'); assert.equal((await response.json() as ConfigObject).model_count, 1); assert.equal((await fetch(url, { method: 'POST', headers })).status, 405); assert.deepEqual(gateway.identity.webui.capabilities, []);
      const untrusted = new GatewayProviderModels({ environment }); calls = []; const config = await loadConfig(selected.path, { env: environment }); await assert.rejects(untrusted.read(config, new URLSearchParams({ provider: 'openai' })), error => error instanceof GatewayReadError && error.status === 501); assert.equal(calls.length, 0); await untrusted.close(); const fallback = await owner.read(config, new URLSearchParams({ provider: 'openai_codex' })); assert.equal(fallback.source, 'fallback'); assert.equal(fallback.error_kind, 'auth_required'); assert.equal(fallback.model_count, 7);
      const secure = new GatewayProviderModels({ bases: ['https://example.invalid/v1'], environment }); await secure.close(); assert.throws(() => new GatewayProviderModels({ bases: ['http://example.invalid/v1'], environment }), /loopback/); assert.throws(() => new GatewayProviderModels({ bases: [base + '?secret=bad'], environment }), /loopback/);
    } finally { await gateway.close(); }
    t.diagnostic(`${cases.length} actual Python advisory catalog responses compared`);
  } finally { await owner.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});

test('catalog bounds, disconnect cancellation and close drain their real local HTTP sockets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-catalog-lifecycle-')), path = join(directory, 'config.json');
  let mode = 'hold', received = 0, active = 0;
  const server = createServer((_req, res) => { received++; if (mode === 'hold') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"data":['); } else if (mode === 'oversize') res.end(' '.repeat(1024 * 1024 + 1)); else if (mode === 'rows') res.end(JSON.stringify({ data: Array.from({ length: 2001 }, (_, index) => ({ id: String(index) })) })); else res.end('SYNTH_INVALID_PRIVATE'); }); server.on('connection', socket => { active++; socket.once('close', () => { active--; }); }); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing fixture address'); const base = `http://127.0.0.1:${address.port}/v1`, owner = new GatewayProviderModels({ bases: [base], environment: {} });
  async function until(check: () => boolean) { const deadline = Date.now() + 3000; while (!check()) { if (Date.now() > deadline) throw new Error('local catalog lifecycle timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } }
  try {
    await writeFile(path, JSON.stringify({ agents: { defaults: { workspace: directory } }, providers: { openai: { apiBase: base, apiKey: 'SYNTH_CATALOG_PRIVATE' } } })); const config = await loadConfig(path, { home: directory, userHome: directory, env: {}, timezone: 'UTC' }), query = new URLSearchParams({ provider: 'openai' }), controller = new AbortController();
    const pending = [owner.read(config, query, controller.signal), ...Array.from({ length: 3 }, () => owner.read(config, query))], results = pending.map(task => task.then(() => false, () => true)); await until(() => received === 4); assert.equal(active, 4);
    await assert.rejects(owner.read(config, query), error => error instanceof GatewayReadError && error.status === 503); controller.abort(); assert.equal(await results[0], true); await until(() => active === 3); await owner.close(); assert.deepEqual(await Promise.all(results), [true, true, true, true]); await until(() => active === 0); await assert.rejects(owner.read(config, query), error => error instanceof GatewayReadError && error.status === 503);
    const next = new GatewayProviderModels({ bases: [base], environment: {} });
    try {
      mode = 'oversize'; await assert.rejects(next.read(config, query), error => error instanceof GatewayReadError && error.status === 413); await until(() => active === 0);
      mode = 'rows'; await assert.rejects(next.read(config, query), error => error instanceof GatewayReadError && error.status === 413); await until(() => active === 0);
      mode = 'invalid'; const invalid = await next.read(config, query); assert.equal(invalid.status, 'error'); assert.doesNotMatch(JSON.stringify(invalid), /SYNTH_INVALID_PRIVATE|SYNTH_CATALOG_PRIVATE/); await until(() => active === 0);
      config.data.providers.openai.apiBase = base + '/unissued'; const before = received; await assert.rejects(next.read(config, query), error => error instanceof GatewayReadError && error.status === 501); assert.equal(received, before);
      config.data.providers.openai.apiBase = base; config.data.providers.openai.useProxy = true; await assert.rejects(next.read(config, query), error => error instanceof GatewayReadError && error.status === 501); assert.equal(received, before);
      assert.equal(await readFile(path, 'utf8'), JSON.stringify({ agents: { defaults: { workspace: directory } }, providers: { openai: { apiBase: base, apiKey: 'SYNTH_CATALOG_PRIVATE' } } }));
    } finally { await next.close(); }
    mode = 'hold'; const settings = await GatewaySettings.create(new GatewayConfiguration(path, { home: directory, userHome: directory, env: {}, timezone: 'UTC' }), { version: '0.4.2', modelCatalogBases: [base] }), gateway = await startGatewayHttp({ secret: 'synthetic-catalog-close', version: '0.4.2', settings }); let stopped = false;
    try {
      const issued = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-catalog-close' } })).json() as { api_token: string }, before = received, blocked = fetch(gateway.url + '/api/settings/provider-models?provider=openai', { headers: { Authorization: `Bearer ${issued.api_token}` } }).then(() => false, () => true);
      await until(() => received === before + 1); assert.equal(active, 1); assert.equal((await fetch(gateway.url + '/api/settings', { headers: { Authorization: `Bearer ${issued.api_token}` } })).status, 200); await gateway.close(); stopped = true; assert.equal(await blocked, true); await until(() => active === 0);
    } finally { if (!stopped) await gateway.close(); }
  } finally { await owner.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});
