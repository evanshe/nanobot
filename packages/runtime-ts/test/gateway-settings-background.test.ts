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
test('background style read matches Python legacy defaults and fails closed for unowned images', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-background-read-')), path = join(directory, 'config.json'), webui = join(directory, 'webui'), style = join(webui, 'background-style'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(webui);
  const configuration = new GatewayConfiguration(path, { home: directory, userHome: directory, env: {}, timezone: 'UTC' }); await configuration.run(async config => { config.data.agents.defaults.workspace = directory; await saveConfig(config); });
  const settings = await GatewaySettings.create(configuration, { version: '0.4.2' }), gateway = await startGatewayHttp({ secret: 'synthetic-background', version: '0.4.2', settings }), url = gateway.url + '/api/settings/background-style'; let compared = 0;
  try {
    assert.equal((await fetch(url)).status, 401); const issued = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-background' } })).json(), headers = { Authorization: `Bearer ${issued.api_token}` }; assert.equal((await fetch(url, { headers: { Authorization: 'Bearer synthetic-background' } })).status, 401); assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${issued.token}` } })).status, 401);
    for (const value of [undefined, '{}', '{"blur":0,"veil":0}', '{"blur":20,"veil":100}', '{"blur":-1,"veil":101}', '{"blur":true,"veil":false}', '{"blur":1.0,"veil":2e0}', '{"blur":-0,"veil":88}', '{"blur":1.5,"veil":"20"}', '{"blur":1.0,"blur":2,"veil":null}', '[]', 'null', '{bad', '\ufeff{"blur":1,"veil":2}', Buffer.from([0xff, 0xfe])]) {
      if (value !== undefined) await writeFile(style, value); const before = value === undefined ? undefined : await readFile(style), child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-background-reference.py', import.meta.url))], { cwd: directory, env: { HOME: directory, PATH: '', PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ directory: webui })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const response = await fetch(url, { headers }); assert.equal(response.status, 200); assert.deepEqual(await response.json(), JSON.parse(output)); if (before !== undefined) assert.deepEqual(await readFile(style), before); compared++;
    }
    assert.equal((await fetch(url, { method: 'POST', headers })).status, 405); const image = gateway.url + '/api/settings/background'; assert.equal((await fetch(image)).status, 401); assert.equal((await fetch(image, { headers })).status, 404); await writeFile(join(webui, 'background.png'), 'unverified raster must not be returned'); const response = await fetch(image, { headers }); assert.equal(response.status, 501); assert.doesNotMatch(await response.text(), /unverified raster/);
    await rm(style); await symlink(path, style); assert.equal((await fetch(url, { headers })).status, 501); assert.deepEqual(issued.terminal.webui.capabilities, []); t.diagnostic(`${compared} complete actual Python background-style reads compared, including numeric lexemes, BOM and invalid UTF-8; preferences are never written`);
  } finally { await gateway.close(); await settings.drain(); await rm(directory, { recursive: true, force: true }); }
});
