import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { loadConfig, startGatewayHttp } from '@nanobot/runtime';
import { GatewayOAuthMetadata } from '../src/gateway/oauth-metadata.ts';
import { settingsProviderSpec } from '../src/gateway/settings-provider-metadata.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
test('owned OAuth metadata matches real Source adapters without refresh, import, writes or credential disclosure', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-oauth-')), root = fileURLToPath(new URL('../../../', import.meta.url)), auth = join(directory, 'auth'), path = join(directory, 'config.json'); await mkdir(auth); await mkdir(join(directory, 'workspace')); await writeFile(path, JSON.stringify({ agents: { defaults: { workspace: join(directory, 'workspace') } } }));
  const options = { home: directory, userHome: directory, env: {}, timezone: 'UTC' }, config = await loadConfig(path, options), available = ['openai_codex', 'github_copilot', 'xai_grok'] as const, names = ['codex.json', 'github-copilot.json', 'xai.json'], cases: { provider: string; filename: string }[] = [], receipts: unknown[] = []; let reads = 0;
  const owner = new GatewayOAuthMetadata({ available }, async target => { assert.ok(target.startsWith(auth + '/')); reads++; });
  try {
    for (const token of [null, { access: 'SYNTH_ACCESS_SECRET', refresh: null, expires: 4102444800000, account_id: 'synthetic-account' }, { access: 'SYNTH_ACCESS_SECRET', refresh: 'SYNTH_REFRESH_SECRET', expires: 1, account_id: 'expired' }, { access: 'SYNTH_ACCESS_SECRET', refresh: null, expires: '1', account_id: 'expired-no-refresh' }, { access: '', refresh: null, expires: 0, account_id: 'empty' }, { access: 'SYNTH_ACCESS_SECRET', refresh: 'SYNTH_REFRESH_SECRET', expires: 'invalid', account_id: 'invalid-expiry' }]) {
      for (const [index, provider] of available.entries()) { const filename = `${cases.length}.json`; if (token !== null) await writeFile(join(auth, filename), JSON.stringify(token)); cases.push({ provider, filename }); if (token === null) await rm(join(auth, names[index]!), { force: true }); else await writeFile(join(auth, names[index]!), JSON.stringify(token)); }
      const snapshot = await owner.snapshot(config); for (const provider of available) receipts.push(snapshot(settingsProviderSpec(provider)!));
    }
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-oauth-metadata-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, PYTHONPATH: root } }); let stdout = '', stderr = ''; child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; }); child.stdin.end(JSON.stringify({ root: directory, cases })); const [code] = await once(child, 'close'); assert.equal(code, 0, stderr); const expected = JSON.parse(stdout); assert.deepEqual(receipts, expected.statuses); assert.deepEqual([...available].sort(), expected.available.sort()); assert.doesNotMatch(JSON.stringify(receipts), /SYNTH_(ACCESS|REFRESH)_SECRET/); assert.equal(reads, 36);
    const before = await readdir(auth), settings = await GatewaySettings.create(new GatewayConfiguration(path, options), { version: '0.4.2', oauthMetadata: { available } }); const payload = await settings.read(), providerRows = payload.providers as { name: string; oauth_login_supported?: boolean; configured: boolean }[]; for (const provider of available) assert.equal(providerRows.find(row => row.name === provider)!.oauth_login_supported, true); assert.deepEqual(await readdir(auth), before); const gateway = await startGatewayHttp({ secret: 'synthetic-owned-oauth', version: '0.4.2', settings });
    try { const endpoint = gateway.url + '/api/settings'; assert.equal((await fetch(endpoint)).status, 401); const bootstrap = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-owned-oauth' } })).json() as { api_token: string }; const response = await fetch(endpoint, { headers: { Authorization: `Bearer ${bootstrap.api_token}` } }); assert.equal(response.status, 200); assert.deepEqual(await response.json(), payload); assert.doesNotMatch(JSON.stringify(payload), /SYNTH_(ACCESS|REFRESH)_SECRET/); assert.deepEqual(gateway.identity.webui.capabilities, []); } finally { await gateway.close(); }
    const canary = join(directory, 'canary.json'); await writeFile(canary, JSON.stringify({ access: 'SYNTH_OUTSIDE_SECRET', refresh: null, expires: 4102444800000 })); const target = join(auth, 'codex.json'); await rm(target); await symlink(canary, target); await assert.rejects(owner.snapshot(config), /unimplemented projection/); await rm(target); await link(canary, target); await assert.rejects(owner.snapshot(config), /unimplemented projection/); assert.match(await readFile(canary, 'utf8'), /SYNTH_OUTSIDE_SECRET/);
    t.diagnostic(`${receipts.length} complete Source status receipts; actual settings composition and linked credential refusal`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
