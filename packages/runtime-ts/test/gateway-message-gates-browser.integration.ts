import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';
for (const python of [false, true]) test(`same-version ${python ? 'Source' : 'TS'} Chrome gates direct shell and automation creation without executing engines`, { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-message-gate-browser-')), root = fileURLToPath(new URL('../../../', import.meta.url)), source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') }; for (const path of Object.values(source)) await mkdir(path); let calls = 0;
  const provider = createServer((_request, response) => { calls++; response.writeHead(500); response.end(); }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); const address = provider.address(); assert.ok(address && typeof address !== 'string'); const providerBase = `http://127.0.0.1:${address.port}/v1`; let runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined, bridge: Awaited<ReturnType<typeof startInternalWebUIBridge>> | undefined, child: ReturnType<typeof spawn> | undefined, exit: Promise<unknown[]> | undefined, url = '', errors = '', pythonOutput = '';
  try {
    if (python) { child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-python-process.py', import.meta.url))], { cwd: directory, env: { PATH: '/usr/bin:/bin', HOME: directory, PYTHONPATH: root } }); child.stderr!.on('data', bytes => { errors += bytes; }); child.stdout!.on('data', bytes => { pythonOutput += bytes; }); const lines = createInterface({ input: child.stdout! }); exit = once(child, 'close'); const ready = once(lines, 'line'); child.stdin!.write(JSON.stringify({ root: join(directory, 'python'), providerBase, secret: 'synthetic', denyExternalNetwork: true }) + '\n'); const [line] = await ready; url = JSON.parse(line).url; }
    else { runtime = await startIsolatedDevelopmentGateway({ enabled: true, source, target, providerBase, version: '0.4.2', model: 'synthetic', secret: 'synthetic' }); bridge = await startInternalWebUIBridge(runtime); url = bridge.url; }
    const browser = spawn(process.execPath, [fileURLToPath(new URL('./gateway-browser-client.mjs', import.meta.url))], { cwd: directory }); let output = '', browserErrors = ''; browser.stdout.on('data', bytes => { output += bytes; }); browser.stderr.on('data', bytes => { browserErrors += bytes; }); browser.stdin.end(JSON.stringify({ gateway: url, internal: true, messageGates: true, messageGatesSupported: python, browserRoot: join(directory, 'browser') })); const [status] = await once(browser, 'close'); assert.equal(status, 0, output + browserErrors); const result = JSON.parse(output.split('\n').find(line => line.startsWith('{"localAssets"'))!); assert.deepEqual(result.messageGates, { shellSupported: python, automationChatSupported: python, unsupportedRequests: 0, reloadFresh: true }); assert.equal(calls, 0); assert.equal(result.externalResponses, 0); t.diagnostic(JSON.stringify({ python, ...result.messageGates, providerRequests: calls }));
  } finally { await bridge?.close(); await runtime?.close(); if (child) { child.stdin!.end(JSON.stringify({ type: 'shutdown' }) + '\n'); const [code] = await exit!; assert.equal(code, 0, errors); assert.equal(JSON.parse(pythonOutput.trim().split('\n').at(-1)!).external_sends, 0); } provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});
