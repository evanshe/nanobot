import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { GatewayReadError } from '../src/gateway/reads.ts';
import type { McpConfigurationAction } from '../src/gateway/settings-mcp-update.ts';
const root = fileURLToPath(new URL('../../../', import.meta.url));
test('ordinary MCP configuration and saved stdio/OAuth metadata match source owners without a connection, account flow or command', { timeout: 45000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-mcp-config-')), workspace = join(directory, 'workspace'); await mkdir(workspace); const canary = join(workspace, 'synthetic-command'); await writeFile(canary, '#!/bin/sh\nprintf execution-forbidden > "$0.executed"\n', { mode: 0o700 });
  const entry = { type: 'streamableHttp', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'SYNTH_MCP_HEADER_PRIVATE' }, enabledTools: ['old_tool'] }, base: ConfigObject = { agents: { defaults: { workspace, timezone: 'UTC', timezoneMode: 'manual' } }, tools: { mcpServers: { existing: entry } } }, cases: { action?: McpConfigurationAction; payload?: ConfigObject; config?: ConfigObject; credentials?: ConfigObject; managed?: string; environment?: Record<string, string> }[] = [
    { action: 'custom', payload: { name: 'SYNTHETIC', transport: 'stdio', command: canary, args: ['public-argument', 'second-public'], env: { SECRET: 'SYNTH_MCP_ENV_PRIVATE' }, tool_timeout: '٢', enabled_tools: ['one', 'two'] } },
    { action: 'custom', payload: { name: 'synthetic', url: 'http://127.0.0.1:1/events/sse', headers: { Authorization: 'SYNTH_MCP_HEADER_PRIVATE' }, tool_timeout: 999, enabled_tools: ['*', 'ignored'] } },
    { action: 'custom', payload: { name: 'synthetic', url: 'http://127.0.0.1:1/mcp', auth: 'oauth' } },
    { action: 'custom', payload: { name: 'synthetic', transport: 'stdio' } }, { action: 'custom', payload: { name: '../escape', command: 'no-command' } }, { action: 'custom', payload: { name: 'synthetic', transport: 'unsupported' } }, { action: 'custom', payload: { name: 'synthetic', command: 'no-command', auth: 'oauth' } }, { action: 'custom', payload: { name: 'synthetic', url: 'http://127.0.0.1:1', headers: { bad: 1 } } }, { action: 'custom', payload: { name: 'synthetic', command: 'no-command', tool_timeout: 'bad' } },
    { action: 'import', payload: { config: { mcpServers: { Alpha: { command: 'synthetic-missing-command', args: ['public'], env: { KEY: 'SYNTH_IMPORT_PRIVATE' }, toolTimeout: 1 }, beta: { transport: 'http', url: 'http://127.0.0.1:1/beta', enabled_tools: [] } } } } },
    { action: 'import', payload: { config: { first: { url: 'http://127.0.0.1:1' }, second: { command: 'synthetic', args: [1] } } } }, { action: 'import', payload: { config: {} } }, { action: 'import', payload: { config: [] } },
    { action: 'tools', payload: { name: 'existing', enabled_tools: [] } }, { action: 'tools', payload: { name: 'existing', enabled_tools: ['named', '*'] } }, { action: 'tools', payload: { name: 'missing', enabled_tools: ['*'] } },
    { action: 'enable', payload: { name: 'context7', context7_api_key: 'SYNTH_CONTEXT_PRIVATE' } }, { action: 'enable', payload: { name: 'brave-search' } }, { action: 'enable', payload: { name: 'microsoft-learn' } }, { action: 'enable', payload: { name: 'unknown' } }, { action: 'proxy', payload: { name: 'existing', use_proxy: false } }, { action: 'remove', payload: { name: 'existing' } }, { action: 'remove', payload: { name: 'missing' } },
    { config: { ...base, tools: { mcpServers: { stdio: { command: 'synthetic-missing-command', args: ['public'], env: { SECRET: 'SYNTH_META_PRIVATE' } }, executable: { command: canary }, oauth: { ...entry, auth: 'oauth' } } } } },
    { config: { ...base, tools: { mcpServers: { oauth: { ...entry, auth: 'oauth' } } } }, credentials: { version: 1, servers: { oauth: { server_fingerprint: createHash('sha256').update(entry.url).digest('hex'), tokens: { access_token: 'SYNTH_ACCESS_PRIVATE' } } }, generations: {} } },
    { config: { ...base, tools: { mcpServers: { oauth: { ...entry, auth: 'oauth' } } } }, credentials: { version: 1, servers: { oauth: { server_fingerprint: 'different-instance', tokens: { access_token: 'SYNTH_ACCESS_PRIVATE' } } }, generations: {} } },
    { action: 'remove', payload: { name: 'existing' }, managed: 'existing' },
  ];
  try {
    const input = cases.map((value, index) => ({ ...value, root: join(directory, 'python-' + index), config: value.config ?? base })), child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-mcp-configuration-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ cases: input })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const expected = JSON.parse(output);
    for (const [index, value] of cases.entries()) {
      const home = join(directory, 'node-' + index), path = join(home, 'config.json'); await mkdir(home); await writeFile(path, JSON.stringify(value.config ?? base)); const options = { home, userHome: home, env: value.environment ?? {}, timezone: 'UTC' }, configuration = new GatewayConfiguration(path, options); await configuration.run(config => saveConfig(config));
      if (value.credentials) { await mkdir(join(home, 'auth')); await writeFile(join(home, 'auth', 'mcp.json'), JSON.stringify(value.credentials)); }
      if (value.managed) { const managed = join(home, 'mcp', value.managed); await mkdir(managed, { recursive: true }); await writeFile(join(managed, 'synthetic-owned-file'), 'synthetic managed data'); await configuration.run(async config => { config.data.tools.mcpServers[value.managed!].cwd = managed; await saveConfig(config); }); }
      const before = await readFile(path, 'utf8'), settings = await GatewaySettings.create(configuration, { version: '0.4.2' }); let actual: ConfigObject;
      try { const result = value.action ? await settings.updateMcp(value.action, value.payload!) : await settings.mcpPresets(), config = await loadConfig(path, options); actual = { status: 200, result, servers: JSON.parse(JSON.stringify(config.data.tools.mcpServers)), unchanged: await readFile(path, 'utf8') === before }; } catch (error) { assert.ok(error instanceof GatewayReadError, String(error)); actual = { status: error.status, error: error.message, unchanged: await readFile(path, 'utf8') === before }; } finally { await settings.drain(); }
      const source = JSON.parse(JSON.stringify(expected[index]).replaceAll(join(directory, 'python-' + index), home)); if (value.action) { delete actual.unchanged; delete source.unchanged; } assert.deepEqual(JSON.parse(JSON.stringify(actual)), source, 'case ' + index + ': ' + JSON.stringify(value.payload)); assert.doesNotMatch(JSON.stringify(actual.result ?? {}), /SYNTH_(?:MCP_HEADER|MCP_ENV|IMPORT|META|ACCESS)_PRIVATE/); if (actual.status !== 200) assert.equal(await readFile(path, 'utf8'), before);
    }
    await assert.rejects(readFile(canary + '.executed'), { code: 'ENOENT' }); t.diagnostic(`${cases.length} complete actual Python MCP configuration/stdio/OAuth metadata cases; zero command/network/account execution`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
