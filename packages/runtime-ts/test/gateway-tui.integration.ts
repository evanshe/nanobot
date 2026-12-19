import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, copyFile, chmod, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';
import type { ConfigObject } from '@nanobot/runtime';
test('same-checkout compiled TUI installs privately, renders a real turn and resumes without execution', { timeout: 90000 }, async t => {
  assert.equal(process.platform, 'linux'); assert.equal(process.arch, 'x64');
  const root = fileURLToPath(new URL('../../../', import.meta.url)), directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-tui-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const installation = join(directory, 'installation'), executable = join(installation, 'bin', 'nanobot-tui'); await mkdir(join(installation, 'bin'), { recursive: true, mode: 0o700 });
  const artifact = join(root, 'tui/dist/nanobot-tui-linux-x64'), manifest = JSON.parse(await readFile(artifact + '.size.json', 'utf8')); assert.equal(manifest.bunVersion, '1.3.13'); await copyFile(artifact, executable); await chmod(executable, 0o700); const digest = createHash('sha256'); for await (const bytes of createReadStream(executable)) digest.update(bytes); assert.equal(digest.digest('hex'), manifest.sha256);
  const protocol = spawnSync(executable, ['--desktop-protocol'], { encoding: 'utf8', cwd: installation, env: { PATH: '/usr/bin:/bin', HOME: installation } }); assert.equal(protocol.status, 0, protocol.stderr); assert.equal(protocol.stdout, '1\n');
  const version = (await readFile(join(root, 'pyproject.toml'), 'utf8')).match(/^version = "([^"]+)"/m)?.[1]; assert.ok(version);
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') }; for (const path of Object.values(source)) await mkdir(path);
  const requests: ConfigObject[] = [], provider = createServer((request, response) => { void (async () => { let body = ''; for await (const bytes of request) body += bytes; requests.push(JSON.parse(body)); response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'synthetic installed TUI answer' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`); })().catch(error => response.destroy(error)); }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); const address = provider.address(); if (!address || typeof address === 'string') throw new Error('missing provider');
  const runtime = await startIsolatedDevelopmentGateway({ enabled: true, source, target, secret: 'synthetic', version, providerBase: `http://127.0.0.1:${address.port}/v1`, model: 'synthetic-model' }), bridge = await startInternalWebUIBridge(runtime);
  try {
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-tui-client.py', import.meta.url))], { cwd: directory, env: { PATH: '/usr/bin:/bin', PYTHONPATH: root, HOME: directory } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ url: bridge.url, installation, executable, profile: join(directory, 'profile'), workspace: target.workspaceRoot, version })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const result = JSON.parse(output); assert.equal(result.firstRendered, true); assert.equal(result.resumedRendered, true); assert.deepEqual(result.exitCodes, [0, 0]); assert.equal(requests.length, 1); assert.equal(requests[0].tools, undefined); assert.match(JSON.stringify(requests[0].messages), /synthetic installed TUI input/);
    const bootstrap = await (await fetch(runtime.gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(); assert.equal(bootstrap.terminal.webui.version, version); assert.deepEqual(bootstrap.terminal.webui.capabilities, []); const history = await (await fetch(runtime.gateway.url + '/api/sessions/' + encodeURIComponent('websocket:' + result.chat_id) + '/webui-thread', { headers: { Authorization: `Bearer ${bootstrap.api_token}` } })).json(); assert.equal(history.events.filter((frame: ConfigObject) => frame.event === 'user_message').length, 1); assert.equal(requests.length, 1); assert.ok(bridge.dataPaths().some(path => path.endsWith('/webui-thread'))); t.diagnostic(JSON.stringify({ version, bunVersion: manifest.bunVersion, installedBytes: manifest.bytes, dataPaths: bridge.dataPaths() }));
  } finally { await bridge.close(); await runtime.close(); provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); }
});
