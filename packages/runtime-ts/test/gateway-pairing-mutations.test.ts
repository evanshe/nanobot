import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveConfig, GatewayReadError } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
const root = fileURLToPath(new URL('../../../', import.meta.url));
test('pairing approve/deny state and complete responses match actual Python without activating channels or overwriting invalid/missing requests', { timeout: 45000 }, async t => {
  const now = 2000000000.25; t.mock.timers.enable({ apis: ['Date'], now: now * 1000 }); const directory = await mkdtemp(join(tmpdir(), 'nanobot-pairing-mutation-')), path = join(directory, 'config.json'), pythonPath = join(directory, 'python/config.json'), storePath = join(directory, 'pairing.json'), pythonStore = join(directory, 'python/pairing.json'), configuration = new GatewayConfiguration(path, { home: directory, userHome: directory, env: {}, timezone: 'UTC' }); await configuration.run(async config => { config.data.agents.defaults.workspace = directory; await saveConfig(config); }); const { mkdir } = await import('node:fs/promises'); await mkdir(join(directory, 'python')); await writeFile(pythonPath, await readFile(path));
  let notices = 0; const settings = await GatewaySettings.create(configuration, { version: '0.4.2', onPairingChanged: () => { notices++; } }), active = { channel: 'synthetic-local-channel', sender_id: 'synthetic-sender', created_at: now - 60, expires_at: now + 120, delivery_status: 'sent' }, fixtures: { approved: ConfigObject; pending: ConfigObject }[] = [ { approved: { private: ['SYNTH_EXISTING_APPROVAL'] }, pending: { 'ABCD-1234': active, '12345678': { ...active, sender_id: 123 }, '12345677': { ...active, sender_id: false }, 'EXPIRED': { ...active, expires_at: now - 1 }, 'MALFORMED': { channel: '', sender_id: 'bad', expires_at: now + 20 } } }, { approved: { constructor: ['synthetic'] }, pending: { ['__proto__']: active, 'ABCD-1234': { ...active, channel: '__proto__', sender_id: { nested: [true, '雪'] } } } } ];
  try {
    for (const fixture of fixtures) for (const action of ['approve', 'deny'] as const) for (const code of ['ABCD-1234', '12345678', '12345677', 'EXPIRED', 'MISSING', '__proto__']) {
      const bytes = '{"approved":' + JSON.stringify(fixture.approved) + ',"pending":{' + Object.entries(fixture.pending).reverse().map(([key, value]) => JSON.stringify(key) + ':' + JSON.stringify(value)).join(',') + '}}'; await writeFile(storePath, bytes); await writeFile(pythonStore, bytes); const before = notices, result = spawnSync(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-pairing-mutation-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, PYTHONPATH: root }, input: JSON.stringify({ path: pythonPath, now, action, code }), encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); const expected = JSON.parse(result.stdout);
      if (expected.status === 404) { await assert.rejects(settings.updatePairing(action, { code }), error => error instanceof GatewayReadError && error.status === 404); assert.equal(await readFile(storePath, 'utf8'), bytes); } else { assert.deepEqual(await settings.updatePairing(action, { code }), expected.payload); assert.deepEqual(JSON.parse(await readFile(storePath, 'utf8')), JSON.parse(await readFile(pythonStore, 'utf8'))); } assert.equal(notices - before, expected.notices);
    }
    const before = await readFile(storePath, 'utf8'); for (const values of [{}, { code: '' }, { code: null }, { code: [] }, { code: 'ABCD-1234', path: '/outside' }] as ConfigObject[]) { await assert.rejects(settings.updatePairing('approve', values), error => error instanceof GatewayReadError && error.status === 400); assert.equal(await readFile(storePath, 'utf8'), before); }
    await writeFile(storePath, '{'); await assert.rejects(settings.updatePairing('approve', { code: 'ABCD-1234' }), error => error instanceof GatewayReadError && error.status === 501); assert.equal(await readFile(storePath, 'utf8'), '{'); const config = JSON.parse(await readFile(path, 'utf8')); assert.equal(Object.values(config.channels).some((row: unknown) => row && typeof row === 'object' && 'enabled' in row && row.enabled === true), false);
  } finally { await settings.drain(); await rm(directory, { recursive: true, force: true }); }
});
