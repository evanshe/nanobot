import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
test('real Chromium loads local application assets while TS data authority refuses unsupported WebUI actions', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-browser-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') }; for (const path of Object.values(source)) await mkdir(path);
  let calls = 0; const provider = createServer((_request, response) => { calls++; response.writeHead(503); response.end(); }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); const address = provider.address(); if (!address || typeof address === 'string') throw new Error('missing provider');
  const gateway = await startIsolatedDevelopmentGateway({ enabled: true, source, target, secret: 'synthetic', version: 'same-release', providerBase: `http://127.0.0.1:${address.port}/v1`, model: 'synthetic-model' });
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./gateway-browser-client.mjs', import.meta.url))]); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ gateway: gateway.gateway.url, browserRoot: join(directory, 'browser') })); const [status] = await once(child, 'close'); assert.equal(status, 0, output + errors); t.diagnostic(output.split("\n").find(line => line.startsWith('{"localAssets"')) ?? "missing browser result"); assert.match(output, /"ready":true/); assert.match(output, /"externalRequests":0/); assert.equal(calls, 0);
    const bootstrap = await (await fetch(gateway.gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(); const sessions = await (await fetch(gateway.gateway.url + '/api/sessions', { headers: { Authorization: `Bearer ${bootstrap.api_token}` } })).json(); assert.deepEqual(sessions.sessions, []); assert.deepEqual(bootstrap.terminal.webui.capabilities, []);
  } finally { await gateway.close(); provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); }
});
