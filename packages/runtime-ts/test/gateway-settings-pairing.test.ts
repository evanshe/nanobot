import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { saveConfig } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { startGatewayHttp } from '../src/gateway/http.ts';
test('pending pairing read matches actual Python without approvals, expiry writes or channel activation', { timeout: 15000 }, async t => {
  const now = 2000000000.25; t.mock.timers.enable({ apis: ['Date'], now: now * 1000 });
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-pairing-read-')), path = join(directory, 'config.json'), store = join(directory, 'pairing.json'), root = fileURLToPath(new URL('../../../', import.meta.url));
  const configuration = new GatewayConfiguration(path, { home: directory, userHome: directory, env: {}, timezone: 'UTC' }); await configuration.run(async config => { config.data.agents.defaults.workspace = directory; await saveConfig(config); });
  const settings = await GatewaySettings.create(configuration, { version: '0.4.2' }), gateway = await startGatewayHttp({ secret: 'synthetic-pairing', version: '0.4.2', settings }), url = gateway.url + '/api/settings/pairing'; let compared = 0;
  try {
    assert.equal((await fetch(url)).status, 401); assert.equal((await fetch(url, { headers: { Authorization: 'Bearer synthetic-pairing' } })).status, 401); const issued = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-pairing' } })).json(), headers = { Authorization: `Bearer ${issued.api_token}` }; assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${issued.token}` } })).status, 401);
    const active = { channel: 'synthetic-channel', sender_id: 'synthetic-sender', created_at: now - 50.125, expires_at: now + 100.5, delivery_status: 'sent' };
    const fixtures = [undefined, { approved: { private: ['SYNTH_APPROVED_PRIVATE'] }, pending: { 'AAAA-BBBB': active, 'EXPR-0000': { ...active, expires_at: now - 1 }, 'NEAR-0000': { ...active, created_at: 0, expires_at: now, delivery_status: 'invalid-must-not-return' }, 'NULL-0000': { ...active, sender_id: null }, 'BOOL-0000': { ...active, expires_at: true }, 'CHAN-0000': { ...active, channel: '' }, 'BAD0-0000': [] } }, { pending: { 'AAAA-BBBB': { ...active, code: 'OVRD-CODE', delivery_status: 'failed' }, 'CCCC-DDDD': { ...active, created_at: null, delivery_status: 'sending' } } }, { approved: {}, pending: null }];
    for (const fixture of fixtures) {
      if (fixture !== undefined) await writeFile(store, JSON.stringify(fixture), { mode: 0o600 }); const before = fixture === undefined ? undefined : await readFile(store, 'utf8'), child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-pairing-reference.py', import.meta.url))], { cwd: directory, env: { HOME: directory, PATH: '', PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ path, now })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const response = await fetch(url, { headers }); assert.equal(response.status, 200); assert.deepEqual(await response.json(), JSON.parse(output)); assert.equal(response.headers.get('cache-control'), 'no-store'); if (before !== undefined) assert.equal(await readFile(store, 'utf8'), before); compared++;
    }
    assert.equal((await fetch(url, { method: 'POST', headers })).status, 405); assert.deepEqual(issued.terminal.webui.capabilities, []);
    await writeFile(store, '{'); assert.equal((await fetch(url, { headers })).status, 501); await rm(store); await symlink(path, store); assert.equal((await fetch(url, { headers })).status, 501); await rm(store); assert.equal(spawnSync('/usr/bin/mkfifo', [store]).status, 0); assert.equal((await fetch(url, { headers })).status, 501); await rm(store);
    await writeFile(store, JSON.stringify({ pending: { 'AAAA-BBBB': { ...active, sender_id: 1 } } })); const numeric = await fetch(url, { headers }); assert.equal(numeric.status, 200); assert.equal((await numeric.json()).requests[0].sender_id, '1'); await writeFile(store, JSON.stringify({ pending: Object.fromEntries(Array.from({ length: 513 }, (_, index) => [String(index), {}])) })); assert.equal((await fetch(url, { headers })).status, 413); assert.equal((await fetch(gateway.url + '/health')).status, 503); t.diagnostic(`${compared} complete actual Python store/projection responses compared at fixed clock; approved senders and expired entries remain untouched`);
  } finally { await gateway.close(); await settings.drain(); await rm(directory, { recursive: true, force: true }); }
});
