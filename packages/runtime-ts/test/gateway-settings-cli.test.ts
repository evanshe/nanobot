import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm, chmod, symlink, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { saveConfig } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { startGatewayHttp } from '../src/gateway/http.ts';
test('installed bundled CLI records match actual Python without executing apps or refreshing catalogs', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-cli-read-')), path = join(directory, 'config.json'), workspace = join(directory, 'workspace'), bin = join(directory, 'bin'), data = join(directory, 'cli-apps'), installed = join(data, 'installed.json'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(workspace); await mkdir(bin);
  const marker = join(directory, 'must-not-execute'); await writeFile(join(bin, 'synthetic-installed'), `#!/bin/sh\nprintf executed > '${marker}'\n`); await chmod(join(bin, 'synthetic-installed'), 0o700);
  const environment = { PATH: bin }, configuration = new GatewayConfiguration(path, { home: directory, userHome: directory, env: environment, timezone: 'UTC' }); await configuration.run(async config => { config.data.agents.defaults.workspace = workspace; await saveConfig(config); });
  const settings = await GatewaySettings.create(configuration, { version: '0.4.2' }), gateway = await startGatewayHttp({ secret: 'synthetic-cli', version: '0.4.2', settings }), url = gateway.url + '/api/settings/cli-apps?installed_only=1'; let compared = 0;
  try {
    assert.equal((await fetch(url)).status, 401); assert.equal((await fetch(url, { headers: { Authorization: 'Bearer synthetic-cli' } })).status, 401); const issued = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-cli' } })).json(), headers = { Authorization: `Bearer ${issued.api_token}` }; assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${issued.token}` } })).status, 401);
    const records = { synthetic: { strategy: 'bundled', entry_point: 'synthetic-installed', display_name: 'Synthetic app', description: 'éofficial remains; Official synthetic fixture\u0085', source: 'local', extra_secret: 'SYNTH_CLI_RECORD_PRIVATE' }, inkscape: { entry_point: 'synthetic-missing', category: 'drawing', source: 'extensions' }, legacy_test: { strategy: 'bundled', entry_point: '', logo_url: '/synthetic-icon', brand_color: '#123456' } };
    for (const variant of ['missing', 'wrapped', 'legacy', 'empty']) {
      if (variant !== 'missing') { await mkdir(data, { recursive: true }); await writeFile(installed, JSON.stringify(variant === 'empty' ? { schema_version: 1, apps: {} } : variant === 'legacy' ? records : { schema_version: 1, apps: records }), { mode: 0o600 }); }
      if (variant === 'wrapped') { const canonical = join(workspace, 'plugins/cli-app-synthetic/skills/cli-app-synthetic'); await mkdir(canonical, { recursive: true }); await writeFile(join(canonical, 'SKILL.md'), 'synthetic'); const legacy = join(workspace, 'skills/cli-app-legacy_test'); await mkdir(legacy, { recursive: true }); await writeFile(join(legacy, 'SKILL.md'), 'synthetic'); }
      const before = await readFile(path, 'utf8'), child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-cli-reference.py', import.meta.url))], { cwd: directory, env: { HOME: directory, PATH: bin, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ path })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const response = await fetch(url, { headers }); assert.equal(response.status, 200); const actual = await response.json(); assert.deepEqual(actual, JSON.parse(output)); assert.equal(actual.installed_count, ['wrapped', 'legacy'].includes(variant) ? 3 : 0); assert.doesNotMatch(JSON.stringify(actual), /SYNTH_CLI_RECORD_PRIVATE/); assert.equal(await readFile(path, 'utf8'), before); compared++;
    }
    assert.equal((await fetch(gateway.url + '/api/settings/cli-apps', { headers })).status, 501); assert.equal((await fetch(url, { method: 'POST', headers })).status, 405);
    await writeFile(installed, JSON.stringify({ apps: { unsupported: { strategy: 'pip' } } })); const bytes = await readFile(installed, 'utf8'); assert.equal((await fetch(url, { headers })).status, 501); assert.equal(await readFile(installed, 'utf8'), bytes);
    await writeFile(installed, JSON.stringify({ apps: {} })); await writeFile(join(data, 'harness_registry_cache.json'), '{}'); assert.equal((await fetch(url, { headers })).status, 501); await rm(join(data, 'harness_registry_cache.json'));
    await rm(installed); await symlink(path, installed); assert.equal((await fetch(url, { headers })).status, 501); await rm(installed); await writeFile(installed, '{'); assert.equal((await fetch(url, { headers })).status, 501); await rm(installed); const fifo = spawnSync('/usr/bin/mkfifo', [installed]); assert.equal(fifo.status, 0); assert.equal((await fetch(url, { headers })).status, 501); await rm(installed); await writeFile(installed, JSON.stringify({ apps: records })); const skill = join(workspace, 'plugins/cli-app-synthetic/skills/cli-app-synthetic/SKILL.md'); await rm(skill); await symlink(path, skill); assert.equal((await fetch(url, { headers })).status, 501); await assert.rejects(access(marker)); assert.deepEqual(issued.terminal.webui.capabilities, []); t.diagnostic(`${compared} actual Python installed-only CLI payloads compared; executable canary never ran; no catalog refresh`);
  } finally { await gateway.close(); await settings.drain(); await rm(directory, { recursive: true, force: true }); }
});

test('saved npm brew uv and unsupported CLI strategies project metadata without invoking package managers', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-cli-strategy-')), path = join(directory, 'config.json'), workspace = join(directory, 'workspace'), bin = join(directory, 'bin'), data = join(directory, 'cli-apps'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(workspace); await mkdir(bin); await mkdir(data);
  const marker = join(directory, 'must-not-run'); for (const name of ['npm', 'brew', 'uv', 'synthetic-entry']) { await writeFile(join(bin, name), `#!/bin/sh\nprintf executed > '${marker}'\n`); await chmod(join(bin, name), 0o700); }
  const environment = { PATH: bin }, configuration = new GatewayConfiguration(path, { home: directory, userHome: directory, env: environment, timezone: 'UTC' }); await configuration.run(async config => { config.data.agents.defaults.workspace = workspace; await saveConfig(config); });
  const settings = await GatewaySettings.create(configuration, { version: '0.4.2' }); let compared = 0;
  try {
    for (const executable of [false, true]) {
      const records: Record<string, Record<string, string>> = {}; for (const strategy of ['npm', 'brew', 'uv', 'UNSUPPORTED', 'unknown-installer']) records['synthetic-' + strategy] = { strategy, entry_point: executable ? 'synthetic-entry' : '', source: 'local', install_cmd: 'must not become executable authority', secret: 'SYNTH_STRATEGY_PRIVATE' };
      await writeFile(join(data, 'installed.json'), JSON.stringify({ apps: records })); const before = await readFile(join(data, 'installed.json'), 'utf8'), child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-cli-reference.py', import.meta.url))], { cwd: directory, env: { HOME: directory, PATH: bin, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ path })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const actual = await settings.cliApps(new URLSearchParams('installed_only=1')); assert.deepEqual(actual, JSON.parse(output)); assert.doesNotMatch(JSON.stringify(actual), /SYNTH_STRATEGY_PRIVATE|must not become executable authority/); assert.equal(await readFile(join(data, 'installed.json'), 'utf8'), before); compared++;
    }
    await assert.rejects(access(marker)); t.diagnostic(`${compared} complete actual Python strategy payloads compared across five strategies; entry point and package manager canaries never ran`);
  } finally { await settings.drain(); await rm(directory, { recursive: true, force: true }); }
});
