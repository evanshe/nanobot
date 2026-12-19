import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { saveConfig } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { startGatewayHttp } from '../src/gateway/http.ts';
test('authenticated cold MCP catalog matches actual Python and refuses configured or plugin integration', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-mcp-settings-')), path = join(directory, 'config.json'), workspace = join(directory, 'workspace'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(workspace);
  const configuration = new GatewayConfiguration(path, { home: directory, userHome: directory, env: {}, timezone: 'UTC' }); await configuration.run(async config => { config.data.agents.defaults.workspace = workspace; config.data.providers.openai.apiKey = 'SYNTH_MCP_READ_PRIVATE'; await saveConfig(config); });
  const settings = await GatewaySettings.create(configuration, { version: '0.4.2' }), gateway = await startGatewayHttp({ secret: 'synthetic-mcp-read', version: '0.4.2', settings }), url = gateway.url + '/api/settings/mcp-presets'; let compared = 0;
  try {
    assert.equal((await fetch(url)).status, 401); assert.equal((await fetch(url, { headers: { Authorization: 'Bearer synthetic-mcp-read' } })).status, 401);
    const issued = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-mcp-read' } })).json(), headers = { Authorization: `Bearer ${issued.api_token}` }; assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${issued.token}` } })).status, 401);
    for (const proxy of ['', 'http://127.0.0.1:1']) {
      await configuration.run(async config => { config.data.network.proxy = proxy; await saveConfig(config); }); const before = await readFile(path, 'utf8');
      const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-mcp-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, NANOBOT_HOME: directory, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ path })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors);
      const response = await fetch(url, { headers }); assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store'); const actual = await response.json(); assert.deepEqual(actual, JSON.parse(output)); assert.equal(actual.installed_count, 0); assert.ok(actual.presets.length > 0); assert.ok(actual.presets.every((row: Record<string, unknown>) => !row.installed && !row.configured && !row.available && !row.runtime_status)); assert.equal(await readFile(path, 'utf8'), before); assert.doesNotMatch(JSON.stringify(actual), /SYNTH_MCP_READ_PRIVATE/); compared++;
    }
    assert.equal((await fetch(url, { method: 'POST', headers })).status, 405);
    const plugins = join(workspace, 'plugins'); await mkdir(plugins); assert.equal((await fetch(url, { headers })).status, 200); await writeFile(join(plugins, 'synthetic-plugin'), 'must not be interpreted'); assert.equal((await fetch(url, { headers })).status, 501); await rm(plugins, { recursive: true }); await symlink(directory, plugins); assert.equal((await fetch(url, { headers })).status, 501); await rm(plugins);
    await configuration.run(async config => { config.data.tools.mcpServers.synthetic = { type: 'streamableHttp', auth: null, command: '', args: [], env: {}, cwd: '', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'SYNTH_MCP_CONFIGURED_PRIVATE' }, useProxy: false, toolTimeout: 20, enabledTools: ['*'] }; await saveConfig(config); }); const before = await readFile(path, 'utf8'), refused = await fetch(url, { headers }); assert.equal(refused.status, 501); assert.doesNotMatch(await refused.text(), /SYNTH_MCP_CONFIGURED_PRIVATE/); assert.equal(await readFile(path, 'utf8'), before); assert.equal((await fetch(gateway.url + '/health')).status, 503); assert.deepEqual(issued.terminal.webui.capabilities, []); t.diagnostic(`${compared} actual Python complete unconfigured MCP catalogs compared; no commands or network services started`);
  } finally { await gateway.close(); await settings.drain(); await rm(directory, { recursive: true, force: true }); }
});
