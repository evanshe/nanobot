import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { saveConfig } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewayRuntimeSettings } from '../src/gateway/runtime-settings.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { startGatewayHttp } from '../src/gateway/http.ts';
test('complete authenticated settings reads match Python and track reversible pending config without exposing credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-settings-full-')), workspace = join(directory, 'workspace'), path = join(directory, 'config.json'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(workspace);
  const configuration = new GatewayConfiguration(path, { home: directory, userHome: directory, env: {}, timezone: 'UTC' }), runtime = new GatewayRuntimeSettings(configuration);
  await configuration.run(async config => { config.data.agents.defaults.workspace = workspace; config.data.agents.defaults.timezone = 'UTC'; config.data.agents.defaults.timezoneMode = 'manual'; config.data.providers.openai.apiKey = 'SYNTH_PRIVATE_SETTINGS_KEY'; await saveConfig(config); });
  const settings = await GatewaySettings.create(configuration, { version: '0.4.2', commit: 'e'.repeat(40) }), gateway = await startGatewayHttp({ secret: 'synthetic-settings-secret', version: '0.4.2', settings });
  async function expected(sections: string[]) {
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ path, version: '0.4.2', commit: 'e'.repeat(40), sections })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); return JSON.parse(output);
  }
  try {
    assert.equal((await fetch(gateway.url + '/api/settings')).status, 401);
    assert.equal((await fetch(gateway.url + '/api/settings', { headers: { Authorization: 'Bearer synthetic-settings-secret' } })).status, 401);
    const issued = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-settings-secret' } })).json() as { api_token: string; token: string };
    assert.equal((await fetch(gateway.url + '/api/settings', { headers: { Authorization: `Bearer ${issued.token}` } })).status, 401);
    const headers = { Authorization: `Bearer ${issued.api_token}` }, before = await readFile(path, 'utf8');
    const read = async () => { const response = await fetch(gateway.url + '/api/settings', { headers }); assert.equal(response.status, 200); return response.json(); };
    assert.deepEqual(await read(), await expected([])); assert.equal(await readFile(path, 'utf8'), before);
    assert.equal((await fetch(gateway.url + '/api/settings', { method: 'POST', headers })).status, 405);
    assert.doesNotMatch(JSON.stringify(await read()), /SYNTH_PRIVATE_SETTINGS_KEY/);
    const baseline = await runtime.read(); await runtime.update({ 'agents.defaults.max_tool_iterations': 7 }); assert.deepEqual(await read(), await expected(['runtime']));
    await runtime.update({ 'agents.defaults.max_tool_iterations': baseline['agents.defaults.max_tool_iterations'] }); assert.deepEqual(await read(), await expected([]));
    await configuration.run(async config => { config.data.agents.defaults.disabledSkills = ['synthetic-hot-skill']; await saveConfig(config); }); assert.equal((await settings.read()).requires_restart, false);
    await runtime.update({ 'gateway.port': 9912 }); assert.equal((await settings.read()).requires_restart, true); assert.equal((await (await GatewaySettings.create(configuration, { version: '0.4.2' })).read()).requires_restart, false);
    assert.equal((await configuration.run(config => config.data.providers.openai.apiKey)), 'SYNTH_PRIVATE_SETTINGS_KEY');
    assert.equal((await fetch(gateway.url + '/health')).status, 503);
  } finally { await gateway.close(); await rm(directory, { recursive: true, force: true }); }
});
