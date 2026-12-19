import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
for (const internal of [false, true]) test(`real Chromium ${internal ? 'recovers a missed internal WebUI stream through reconnect and reload' : 'refuses unsupported public WebUI actions'} using local assets`, { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-browser-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') }; for (const path of Object.values(source)) await mkdir(path);
  let calls = 0, releaseAnswer: (() => void) | undefined; const provider = createServer((request, response) => { void (async () => { let body = ''; for await (const bytes of request) body += bytes; calls++; assert.equal(JSON.parse(body).tools, undefined); response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'synthetic browser ans' }, finish_reason: null }] })}\n\n`); releaseAnswer = () => response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'wer' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`); if (!internal) releaseAnswer(); })().catch(error => response.destroy(error)); }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); const address = provider.address(); if (!address || typeof address === 'string') throw new Error('missing provider');
  const gateway = await startIsolatedDevelopmentGateway({ enabled: true, source, target, secret: 'synthetic', version: 'same-release', apiKey: 'synthetic-browser-provider-key', providerBase: `http://127.0.0.1:${address.port}/v1`, model: 'synthetic-model' });
  const bridge = internal ? await startInternalWebUIBridge(gateway) : undefined;
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./gateway-browser-client.mjs', import.meta.url))]); let output = '', errors = '', dropped = false; child.stdout.on('data', bytes => { output += bytes; if (internal && !dropped && output.includes('"stage5Phase":"disconnect"')) { dropped = true; bridge!.disconnectAll(); releaseAnswer?.(); } }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ gateway: bridge?.url ?? gateway.gateway.url, internal, browserRoot: join(directory, 'browser') })); const [status] = await once(child, 'close'); assert.equal(status, 0, output + errors); t.diagnostic(output.split("\n").find(line => line.startsWith('{"localAssets"')) ?? "missing browser result"); assert.match(output, /"ready":true/); assert.match(output, /"externalRequests":0/); assert.equal(calls, internal ? 1 : 0); if (internal) { assert.match(output, /"displayedAnswer":true/); assert.match(output, /"reloadRecovered":true/); assert.match(output, /"automaticReconnectRecovered":true/); assert.equal(dropped, true); assert.ok(bridge!.dataPaths().includes('/api/settings')); }
    const bootstrap = await (await fetch(gateway.gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(); const sessions = await (await fetch(gateway.gateway.url + '/api/sessions', { headers: { Authorization: `Bearer ${bootstrap.api_token}` } })).json(); assert.equal(sessions.sessions.length, internal ? 1 : 0); assert.deepEqual(bootstrap.terminal.webui.capabilities, []);
  } finally { await bridge?.close(); await gateway.close(); provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); }
});
