import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { saveConfig } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewayRuntimeSettings } from '../src/gateway/runtime-settings.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { startGatewayHttp } from '../src/gateway/http.ts';
import { object } from '../src/config/decoder.ts';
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

test('pilot settings stay live when the gateway publishes its actual WebSocket address', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-settings-listener-'));
  const configuration = new GatewayConfiguration(join(directory, 'config.json'), { home: directory, userHome: directory, env: {}, timezone: 'UTC' });
  try {
    await configuration.run(async config => {
      config.data.channels.websocket = { enabled: true, host: '127.0.0.1', port: 0, maxMessageBytes: 37748736 };
      await saveConfig(config);
    });
    const settings = await GatewaySettings.create(configuration, { version: '0.4.2', liveWebsocketAddress: true });
    await configuration.run(async config => {
      const websocket = config.data.channels.websocket;
      assert.ok(object(websocket));
      websocket.host = '127.0.0.1';
      websocket.port = 51912;
      await saveConfig(config);
    });
    assert.equal((await settings.read()).requires_restart, false);
    await configuration.run(async config => {
      const websocket = config.data.channels.websocket;
      assert.ok(object(websocket));
      websocket.maxMessageBytes = 41943040;
      await saveConfig(config);
    });
    assert.equal((await settings.read()).requires_restart, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('restricted settings mutation projects inside the config FIFO and refuses unimplemented changes atomically', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-settings-update-')), path = join(directory, 'config.json'), configuration = new GatewayConfiguration(path, { home: directory, userHome: directory, env: {}, timezone: 'UTC' });
  await configuration.run(async config => { config.data.agents.defaults.workspace = directory; config.data.agents.defaults.timezone = 'UTC'; config.data.agents.defaults.timezoneMode = 'manual'; config.data.agents.defaults.dream.enabled = false; config.data.agents.defaults.langfuseEnabled = false; config.data.tools.my.enable = false; config.data.tools.cliApps.enable = false; config.data.tools.webuiAllowRemotePackageInstall = false; config.data.tools.exec.enable = false; config.data.tools.restrictToWorkspace = true; config.data.providers.openai.apiKey = 'SYNTH_KEEP_PRIVATE_UPDATE'; await saveConfig(config); });
  const settings = await GatewaySettings.create(configuration, { version: '0.4.2', developmentRuntimeUpdates: true }), runtime = new GatewayRuntimeSettings(configuration);
  try {
    const baseline = await runtime.read(), before = await readFile(path, 'utf8');
    await assert.rejects((await GatewaySettings.create(configuration, { version: '0.4.2' })).updateRuntime({ values: {} }), /not enabled/);
    const invalid: ConfigObject[] = [{ values: [] }, { values: {}, localBrowser: true }, { values: { 'agents.defaults.max_tool_iterations': 7, 'tools.exec.enable': true } }, { values: { 'agents.defaults.dream.enabled': true } }, { values: { 'gateway.host': '0.0.0.0' } }, { values: { 'tools.webui_allow_remote_package_install': true } }];
    for (const payload of invalid) { await assert.rejects(settings.updateRuntime(payload)); assert.equal(await readFile(path, 'utf8'), before); }
    await assert.rejects(settings.updateRuntime({ values: { 'tools.webui_allow_remote_package_install': true } }, { localBrowser: true }), /webui.features.execution.v1/); assert.equal(await readFile(path, 'utf8'), before);
    const [first, second] = await Promise.all([settings.updateRuntime({ values: { 'agents.defaults.max_tool_iterations': 7 } }), settings.updateRuntime({ values: { 'agents.defaults.max_tool_result_chars': 2048, 'agents.defaults.provider_retry_mode': 'persistent' } })]);
    const firstRuntime = first.runtime_config as Record<string, unknown>, secondRuntime = second.runtime_config as Record<string, unknown>;
    assert.equal(firstRuntime['agents.defaults.max_tool_iterations'], 7); assert.equal(firstRuntime['agents.defaults.max_tool_result_chars'], baseline['agents.defaults.max_tool_result_chars']); assert.equal(secondRuntime['agents.defaults.max_tool_iterations'], 7); assert.equal(secondRuntime['agents.defaults.max_tool_result_chars'], 2048); assert.equal(secondRuntime['agents.defaults.provider_retry_mode'], 'persistent'); assert.deepEqual(second.apply_state, { status: 'pending', sections: ['runtime'] });
    const saved = await readFile(path, 'utf8'); assert.deepEqual(await settings.updateRuntime({ values: {} }), second); assert.equal(await readFile(path, 'utf8'), saved); assert.doesNotMatch(JSON.stringify(second), /SYNTH_KEEP_PRIVATE_UPDATE/);
    await assert.rejects(runtime.updateAndProject({ 'agents.defaults.max_tool_iterations': 9 }, {}, () => { throw new Error('projection refused'); }), /projection refused/); assert.equal(await readFile(path, 'utf8'), saved);
    const restored = await settings.updateRuntime({ values: baseline }); assert.equal(restored.requires_restart, false); assert.equal(await configuration.run(config => config.data.providers.openai.apiKey), 'SYNTH_KEEP_PRIVATE_UPDATE');
  } finally { await settings.drain(); await rm(directory, { recursive: true, force: true }); }
});
