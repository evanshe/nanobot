import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadConfig, startGatewayHttp, GatewayReadError } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { settingsModelApi } from '../src/gateway/settings-model-api.ts';
import { settingsCatalog } from '../src/gateway/settings-provider-metadata.ts';
test('model API preview matches Python routing without loading accounts, calling providers or changing configuration', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-model-api-')), workspace = join(directory, 'workspace'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(workspace);
  const cases: { path: string; query: Record<string, string>; raw: string }[] = [];
  async function add(query: Record<string, string>, providers: ConfigObject = {}, extra: ConfigObject = {}) { const path = join(directory, `${cases.length}.json`), raw = JSON.stringify({ agents: { defaults: { workspace, timezone: 'UTC', timezoneMode: 'manual' } }, providers, ...extra }); await writeFile(path, raw); cases.push({ path, query, raw }); }
  for (const spec of settingsCatalog.providers) {
    await add({ model: spec.builtin_models[0]?.id as string || 'synthetic-model', provider: spec.name }, { [spec.config_key]: { apiKey: 'SYNTH_MODEL_API_PRIVATE', ...(spec.is_direct || spec.is_local || spec.accepts_legacy_custom_config ? { apiBase: 'http://127.0.0.1:1/v1' } : {}) } });
  }
  for (const model of ['github-copilot/gpt-5.4-mini', 'gpt-4.1', 'unknown-model']) for (const reasoning_effort of ['none', 'high']) await add({ model, provider: 'github_copilot', reasoning_effort });
  await add({ model: '' }); await add({ model: 'unknown-model' }); await add({ model: 'unknown-model', provider: 'unknown-provider' }); await add({ model: 'gpt-5.4', provider: 'openai' });
  for (const model of ['gpt-5.4', 'o3', 'openai/gpt-5.4', 'unknown-model']) for (const base of ['', 'https://api.openai.com/v1', 'http://127.0.0.1:1/v1']) await add({ model, provider: 'openai', reasoning_effort: 'high' }, { openai: { apiKey: '${SYNTH_KEY}', apiBase: base || null } });
  for (const preferredApi of ['chat_completions', 'responses', 'anthropic_messages']) await add({ model: 'synthetic-model', provider: 'Synthetic-Custom' }, { 'synthetic-custom': { apiBase: 'http://127.0.0.1:1/v1', api: { supportedApis: ['chat_completions', 'responses', 'anthropic_messages'], preferredApi } } });
  await add({ model: 'gpt-5.4', provider: 'openai' }, { openai: { apiKey: 'SYNTH_MODEL_API_PRIVATE', extraBody: { tools: [{ type: 'web_search_preview' }] } } });
  await add({ model: 'synthetic-model', provider: 'openai' }, { openai: { apiKey: 'SYNTH_MODEL_API_PRIVATE', useProxy: true } });
  await add({ model: 'synthetic-model', provider: 'azure_openai' });
  await add({ model: 'synthetic-model', provider: 'custom' });
  await add({ model: 'Synthetic-Custom/model' }, { 'Synthetic-Custom': { apiBase: 'http://127.0.0.1:1/v1' } });
  for (const base of ['https://api.deepseek.com', 'https://api.deepseek.com/v1/', 'https://api.deepseek.com:443/v1', 'http://127.0.0.1:1/v1']) for (const model of ['deepseek-flash', 'deepseek-v4-pro', 'unknown-model']) await add({ model, provider: 'deepseek' }, { deepseek: { apiKey: 'SYNTH_MODEL_API_PRIVATE', apiBase: base } });
  await add({ model: 'gpt-4.1', provider: 'openai', reasoning_effort: 'none' }, { openai: { apiKey: 'SYNTH_MODEL_API_PRIVATE' } });
  await add({ model: 'gpt-4.1', provider: 'openai', reasoning_effort: 'high' }, { openai: { apiKey: 'SYNTH_MODEL_API_PRIVATE' } });
  await add({ model: 'synthetic-model', provider: 'openai' }, { openai: { apiKey: 'SYNTH_MODEL_API_PRIVATE', useProxy: true } }, { network: { proxy: 'http://127.0.0.1:9' } });
  await add({ model: 'synthetic-model', provider: 'openai' }, { openai: { apiKey: '${SYNTH_MISSING_KEY}' } });
  const environment = { SYNTH_KEY: 'SYNTH_MODEL_API_PRIVATE' }, options = { home: directory, userHome: directory, env: environment, timezone: 'UTC' };
  try {
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-model-api-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ cases, environment })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const expected = JSON.parse(output);
    for (const [index, fixture] of cases.entries()) {
      const config = await loadConfig(fixture.path, options), query = new URLSearchParams(fixture.query); let actual: unknown;
      try { actual = { status: 200, value: settingsModelApi(config, query, environment) }; } catch (error) { if (!(error instanceof GatewayReadError)) throw error; actual = { status: error.status, message: error.message }; }
      if (fixture.raw.includes('SYNTH_MISSING_KEY')) { assert.equal(expected[index].status, 400); assert.match(expected[index].message, /missing environment variable/); assert.deepEqual(actual, { status: 400, message: 'configuration environment reference is not set' }); } else assert.deepEqual(actual, expected[index], JSON.stringify(fixture.query)); assert.equal(await readFile(fixture.path, 'utf8'), fixture.raw); assert.doesNotMatch(JSON.stringify(actual), /SYNTH_MODEL_API_PRIVATE/);
    }
    const path = cases.find(item => item.query.provider === 'openai' && item.query.model === 'gpt-5.4' && item.raw.includes('SYNTH_KEY'))!.path, configuration = new GatewayConfiguration(path, options), settings = await GatewaySettings.create(configuration, { version: '0.4.2' }), gateway = await startGatewayHttp({ secret: 'synthetic-api-preview', version: '0.4.2', settings });
    try {
      const endpoint = gateway.url + '/api/settings/model-api?model=gpt-5.4&provider=openai'; assert.equal((await fetch(endpoint)).status, 401); assert.equal((await fetch(endpoint, { headers: { Authorization: 'Bearer synthetic-api-preview' } })).status, 401);
      const issued = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-api-preview' } })).json() as { api_token: string; token: string }; assert.equal((await fetch(endpoint, { headers: { Authorization: `Bearer ${issued.token}` } })).status, 401);
      const headers = { Authorization: `Bearer ${issued.api_token}` }, response = await fetch(endpoint, { headers }); assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store'); assert.deepEqual(await response.json(), await settings.modelApi(new URLSearchParams({ model: 'gpt-5.4', provider: 'openai' }))); assert.equal((await fetch(endpoint, { method: 'POST', headers })).status, 405);
      assert.equal((await fetch(gateway.url + '/api/settings/model-api?model=' + 'x'.repeat(4097), { headers })).status, 413);
      const unsupported = await fetch(gateway.url + '/api/settings/model-api?model=synthetic-model&provider=github_copilot', { headers }); assert.equal(unsupported.status, 200); assert.deepEqual(await unsupported.json(), { provider: 'github_copilot', api: 'chat_completions' }); assert.equal((await settings.read()).model_api_resolution_supported, true); assert.deepEqual(gateway.identity.webui.capabilities, []);
    } finally { await gateway.close(); }
    t.diagnostic(`${cases.length} actual Python model API responses compared`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
