import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { saveConfig } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { startGatewayHttp } from '../src/gateway/http.ts';
test('authenticated MCP catalog matches Python, ignores non-packages and reports saved authorization without activating integrations', { timeout: 20000 }, async t => {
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
    const plugins = join(workspace, 'plugins'); await mkdir(plugins); assert.equal((await fetch(url, { headers })).status, 200); await writeFile(join(plugins, 'synthetic-plugin'), 'must not be interpreted'); assert.equal((await fetch(url, { headers })).status, 200); await rm(plugins, { recursive: true }); await symlink(directory, plugins); assert.equal((await fetch(url, { headers })).status, 403); await rm(plugins);
    await configuration.run(async config => { config.data.tools.mcpServers.synthetic = { type: 'streamableHttp', auth: 'oauth', command: '', args: [], env: {}, cwd: '', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'SYNTH_MCP_CONFIGURED_PRIVATE' }, useProxy: false, toolTimeout: 20, enabledTools: ['*'] }; await saveConfig(config); }); const before = await readFile(path, 'utf8'), refused = await fetch(url, { headers }); assert.equal(refused.status, 200); const oauth = await refused.json(); assert.equal(oauth.presets.find((row: Record<string, unknown>) => row.name === 'synthetic').status, 'authorization_required'); assert.doesNotMatch(JSON.stringify(oauth), /SYNTH_MCP_CONFIGURED_PRIVATE/); assert.equal(await readFile(path, 'utf8'), before); assert.equal((await fetch(gateway.url + '/health')).status, 503); assert.deepEqual(issued.terminal.webui.capabilities, []); t.diagnostic(`${compared} actual Python complete unconfigured MCP catalogs compared; no commands or network services started`);
  } finally { await gateway.close(); await settings.drain(); await rm(directory, { recursive: true, force: true }); }
});

test('custom HTTP MCP configuration read matches Python without connection or secret disclosure', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-mcp-custom-')), path = join(directory, 'config.json'), workspace = join(directory, 'workspace'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(workspace);
  let connections = 0; const service = createServer((_request, response) => { connections++; response.writeHead(500); response.end(); }); service.listen(0, '127.0.0.1'); await once(service, 'listening'); const address = service.address(); if (!address || typeof address === 'string') throw new Error('missing synthetic MCP service'); const base = `http://127.0.0.1:${address.port}`;
  const configuration = new GatewayConfiguration(path, { home: directory, userHome: directory, env: {}, timezone: 'UTC' }); await configuration.run(async config => { config.data.agents.defaults.workspace = workspace; await saveConfig(config); });
  const settings = await GatewaySettings.create(configuration, { version: '0.4.2' }), gateway = await startGatewayHttp({ secret: 'synthetic-custom-mcp', version: '0.4.2', settings });
  const issued = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-custom-mcp' } })).json(), headers = { Authorization: `Bearer ${issued.api_token}` }, url = gateway.url + '/api/settings/mcp-presets'; let compared = 0;
  const server = { type: null, auth: null, command: '', args: ['SYNTH_ARGS_PRIVATE'], env: { SECRET: 'SYNTH_ENV_PRIVATE' }, cwd: '', url: base + '/mcp?token=SYNTH_QUERY_PRIVATE#SYNTH_FRAGMENT_PRIVATE', headers: { Authorization: 'Bearer SYNTH_HEADER_PRIVATE' }, useProxy: true, toolTimeout: 20, enabledTools: ['synthetic_tool'] };
  try {
    for (const variant of ['single', 'multiple', 'explicit']) {
      await configuration.run(async config => { config.data.tools.mcpServers = { Custom: { ...server } }; if (variant !== 'single') { config.data.tools.mcpServers['😀'] = { ...server, url: base + '/sse///', enabledTools: [] }; config.data.tools.mcpServers['\ue000'] = { ...server, type: 'sse', url: base + '/events?api_key=SYNTH_QUERY_PRIVATE', useProxy: false }; } if (variant === 'explicit') config.data.tools.mcpServers.Custom.type = 'streamableHttp'; await saveConfig(config); });
      const before = await readFile(path, 'utf8'), child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-mcp-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, NANOBOT_HOME: directory, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ path })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const response = await fetch(url, { headers }); assert.equal(response.status, 200); const actual = await response.json(); assert.deepEqual(actual, JSON.parse(output)); assert.equal(actual.installed_count, variant === 'single' ? 1 : 3); const custom = actual.presets.filter((row: Record<string, unknown>) => row.source === 'custom'); assert.ok(custom.every((row: Record<string, unknown>) => row.status === 'configured' && !row.runtime_status)); assert.doesNotMatch(JSON.stringify(actual), /SYNTH_(?:ARGS|ENV|QUERY|FRAGMENT|HEADER)_PRIVATE/); assert.equal(await readFile(path, 'utf8'), before); assert.equal(connections, 0); compared++;
    }
    for (const unsupported of [{ ...server, url: 'http://SYNTH_USER_PRIVATE:SYNTH_PASSWORD_PRIVATE@127.0.0.1:1/mcp' }, { ...server, url: 'file:///SYNTH_PATH_PRIVATE' }]) {
      await configuration.run(async config => { config.data.tools.mcpServers = { Custom: unsupported }; await saveConfig(config); }); const before = await readFile(path, 'utf8'), response = await fetch(url, { headers }); assert.equal(response.status, 501); assert.doesNotMatch(await response.text(), /SYNTH_.*PRIVATE/); assert.equal(await readFile(path, 'utf8'), before);
    }
    const metadata = (await import('../src/gateway/settings-mcp-catalog.json', { with: { type: 'json' } })).default; await configuration.run(async config => { config.data.tools.mcpServers = { [metadata.presets[0].name]: { ...server, auth: 'oauth' } }; await saveConfig(config); }); assert.equal((await fetch(url, { headers })).status, 200);
    assert.equal(connections, 0); t.diagnostic(`${compared} complete actual Python custom HTTP MCP payloads compared; zero service connections`);
  } finally { await gateway.close(); await settings.drain(); service.closeAllConnections(); await new Promise<void>(resolve => service.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});

test('built-in HTTP MCP rows and explicit environment presence match complete Python catalogs', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-mcp-builtin-')), path = join(directory, 'config.json'), workspace = join(directory, 'workspace'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(workspace);
  const metadata = (await import('../src/gateway/settings-mcp-catalog.json', { with: { type: 'json' } })).default, definitions: Record<string, { target: string[]; value_prefix: string; env_var: string | null }[]> = (await import('../src/gateway/settings-mcp-fields.json', { with: { type: 'json' } })).default; let compared = 0;
  try {
    for (const variant of ['missing', 'values', 'environment', 'unconfigured-environment']) {
      const environment: Record<string, string> = {}; if (variant.includes('environment')) for (const fields of Object.values(definitions)) for (const field of fields) if (field.env_var) environment[field.env_var] = 'SYNTH_MCP_ENVIRONMENT_PRIVATE';
      const configuration = new GatewayConfiguration(path, { home: directory, userHome: directory, env: environment, timezone: 'UTC' });
      await configuration.run(async config => {
        config.data.agents.defaults.workspace = workspace; config.data.tools.mcpServers = {};
        if (variant !== 'unconfigured-environment') for (const row of metadata.presets) {
          const server = { type: 'streamableHttp' as const, auth: null, command: '', args: [] as string[], env: {} as Record<string, string>, cwd: '', url: 'http://127.0.0.1:1/synthetic-mcp', headers: {} as Record<string, string>, useProxy: false, toolTimeout: 20, enabledTools: ['*'] };
          if (variant === 'values') for (const field of definitions[row.name]) {
            const [kind, key] = field.target, value = 'SYNTH_MCP_VALUE_PRIVATE'; if (kind === 'env') server.env[key] = value; if (kind === 'header') server.headers[key] = field.value_prefix + value; if (kind === 'arg') server.args.push(key + '=' + value); if (kind === 'url_param') { const url = new URL(server.url); url.searchParams.append(key, value); server.url = url.toString(); }
          }
          config.data.tools.mcpServers[row.name] = server;
        }
        await saveConfig(config);
      });
      const settings = await GatewaySettings.create(configuration, { version: '0.4.2' });
      try {
        const before = await readFile(path, 'utf8'), child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-mcp-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, NANOBOT_HOME: directory, PYTHONPATH: root, ...environment } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ path })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const actual = await settings.mcpPresets(); assert.deepEqual(actual, JSON.parse(output)); assert.equal(await readFile(path, 'utf8'), before); assert.doesNotMatch(JSON.stringify(actual), /SYNTH_MCP_(?:VALUE|ENVIRONMENT)_PRIVATE/); compared++;
      } finally { await settings.drain(); }
    }
    t.diagnostic(`${compared} complete actual Python built-in/environment catalogs compared across ${metadata.presets.length} preset definitions; no live connection owner`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
