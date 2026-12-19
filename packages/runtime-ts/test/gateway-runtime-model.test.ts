import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { loadConfig, saveConfig } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { DevelopmentModelRuntime } from '../src/gateway/development-model-runtime.ts';
async function until(check: () => boolean): Promise<void> { const deadline = Date.now() + 5000; while (!check()) { if (Date.now() > deadline) throw new Error('runtime model condition timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } }
async function connect(url: string, webui: boolean) {
  const issued = await (await fetch(url + (webui ? '/webui/bootstrap' : '/auth/token'), { headers: { Authorization: 'Bearer synthetic-runtime-model' } })).json(), frames: ConfigObject[] = [], socket = new WebSocket(url.replace('http:', 'ws:') + '/ws?token=' + issued.token);
  socket.on('message', bytes => frames.push(JSON.parse(bytes.toString()))); await until(() => frames.some(frame => frame.event === 'ready'));
  return { socket, frames, notices: () => frames.filter(frame => frame.event === 'runtime_model_updated') };
}
test('committed model settings fan out to idle authenticated connections without attaching chats or executing models', { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-runtime-model-')), source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'target-config'), stateRoot: join(directory, 'target-state'), workspaceRoot: join(directory, 'target-workspace') }; for (const path of Object.values(source)) await mkdir(path);
  let requests = 0; const provider = createServer((_request, response) => { requests++; response.writeHead(500); response.end(); }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); const address = provider.address(); assert.ok(address && typeof address !== 'string');
  const runtime = await startIsolatedDevelopmentGateway({ enabled: true, source, target, secret: 'synthetic-runtime-model', version: '0.4.2', model: 'synthetic-initial', apiKey: 'SYNTH_RUNTIME_MODEL_PRIVATE', providerBase: `http://127.0.0.1:${address.port}/v1` }), bridge = await startInternalWebUIBridge(runtime), peers: Awaited<ReturnType<typeof connect>>[] = [];
  try {
    const owner = await connect(bridge.url, true), idle = await connect(bridge.url, true), ordinary = await connect(runtime.gateway.url, false), unadmitted = await connect(runtime.gateway.url, true); peers.push(owner, idle, ordinary, unadmitted);
    const retiredFrames: ConfigObject[] = [], retired = { send(frame: ConfigObject) { retiredFrames.push(frame); } }; assert.throws(() => runtime.internal.webui.connect(false, retired), /access_denied/); runtime.internal.webui.connect(true, retired); await runtime.internal.webui.disconnect(retired); assert.throws(() => runtime.internal.webui.connect(true, retired), /closing/);
    async function update(id: string, payload: ConfigObject, action = 'settings.agent.update') { owner.socket.send(JSON.stringify({ type: 'webui_request', request_id: id, action, payload })); await until(() => owner.frames.some(frame => frame.event === 'webui_response' && frame.request_id === id)); return owner.frames.find(frame => frame.event === 'webui_response' && frame.request_id === id)!; }
    async function barrier() { await Promise.all(peers.filter(peer => peer.socket.readyState === WebSocket.OPEN).map(async peer => { const done = once(peer.socket, 'pong'); peer.socket.ping(); await done; })); }
    const expected: ConfigObject[] = []; async function notice(model: string, preset?: string) { expected.push({ event: 'runtime_model_updated', model_name: model, ...(preset ? { model_preset: preset } : {}) }); await until(() => [owner, idle, ordinary].every(peer => peer.notices().length === expected.length)); for (const peer of [owner, idle, ordinary]) assert.deepEqual(peer.notices(), expected); }
    assert.equal((await update('runtime:legacy', { model: 'synthetic-next' })).ok, true); await notice('synthetic-next');
    assert.equal((await update('runtime:noop', { model: 'synthetic-next' })).ok, true); assert.equal((await update('runtime:invalid', { provider: 'anthropic' })).ok, false); await barrier(); for (const peer of [owner, idle, ordinary]) assert.deepEqual(peer.notices(), expected);
    assert.equal((await update('runtime:migrate', {}, 'settings.model_configuration.migrate')).ok, true); await notice('synthetic-next', 'synthetic-next');
    assert.equal((await update('runtime:create', { name: 'Alternate', model: 'synthetic-alternate', provider: 'openai' }, 'settings.model_configuration.create')).ok, true); await barrier(); assert.equal(owner.notices().length, expected.length);
    assert.equal((await update('runtime:order', { order: ['Alternate', 'synthetic-next'] }, 'settings.model_call_order.update')).ok, true); await notice('synthetic-alternate', 'Alternate');
    assert.equal((await update('runtime:edit', { name: 'Alternate', model: 'synthetic-edited' }, 'settings.model_configuration.update')).ok, true); await notice('synthetic-edited', 'Alternate');
    assert.equal((await update('runtime:rename', { name: 'Alternate', new_name: 'Renamed alternate' }, 'settings.model_configuration.update')).ok, true); await notice('synthetic-edited', 'Renamed alternate');
    assert.equal((await update('runtime:delete', { name: 'synthetic-next' }, 'settings.model_configuration.delete')).ok, true); await barrier(); assert.equal(owner.notices().length, expected.length);
    const closed = once(idle.socket, 'close'); idle.socket.close(); await closed; assert.equal((await update('runtime:default', { model_preset: 'default' })).ok, true); await until(() => ordinary.notices().length === 6 && owner.notices().length === 6); assert.equal(idle.notices().length, 5); assert.deepEqual(owner.notices().at(-1), { event: 'runtime_model_updated', model_name: 'synthetic-next' }); assert.deepEqual(retiredFrames, []); assert.deepEqual(unadmitted.notices(), []);
    const bootstrap = await (await fetch(runtime.gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-runtime-model' } })).json(); assert.equal(bootstrap.model_name, 'synthetic-next'); assert.deepEqual(bootstrap.terminal.webui.capabilities, []); const sessions = await (await fetch(runtime.gateway.url + '/api/sessions', { headers: { Authorization: `Bearer ${bootstrap.api_token}` } })).json(); assert.deepEqual(sessions.sessions, []); assert.doesNotMatch(JSON.stringify(owner.notices()), /SYNTH_RUNTIME_MODEL_PRIVATE|nbwt_|websocket:|turn_seq/); assert.equal(requests, 0);
  } finally { for (const peer of peers) peer.socket.terminate(); await bridge.close(); await runtime.close(); provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});
test('runtime model notifications follow successful atomic save and skip projection or filesystem failures', { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-runtime-model-save-')), path = join(directory, 'config.json'), backup = path + '.saved', options = { home: directory, userHome: directory, env: {}, timezone: 'UTC' }, binding = { providerBase: 'http://127.0.0.1:1/v1', apiKey: 'SYNTH_RUNTIME_PRIVATE' }, notifications: object[] = []; let settings: GatewaySettings | undefined;
  try {
    const config = await loadConfig(path, options); config.data.agents.defaults.workspace = directory; config.data.agents.defaults.model = 'synthetic-before'; config.data.agents.defaults.provider = 'openai'; config.data.providers.openai.apiBase = binding.providerBase; config.data.providers.openai.apiKey = binding.apiKey; await saveConfig(config); const raw = await readFile(path, 'utf8');
    settings = await GatewaySettings.create(new GatewayConfiguration(path, options), { version: '0.4.2', developmentModelRuntime: new DevelopmentModelRuntime(binding, { chatStream: async () => { throw new Error('no model execution'); } }), onRuntimeModelChanged: (model, preset) => { notifications.push({ model, preset }); } }); const owner = settings, project = owner.project.bind(owner);
    owner.project = async () => { throw new Error('synthetic projection failure'); }; await assert.rejects(owner.updateAgent({ model: 'must-not-notify' }), /projection failure/); assert.deepEqual(notifications, []); assert.equal(await readFile(path, 'utf8'), raw);
    owner.project = async config => { const value = await project(config); await rename(path, backup); await mkdir(path); return value; }; await assert.rejects(owner.updateAgent({ model: 'must-not-notify' })); assert.deepEqual(notifications, []); assert.equal(await readFile(backup, 'utf8'), raw); await rm(path, { recursive: true }); await rename(backup, path); owner.project = project;
    await owner.updateAgent({ model: 'synthetic-after' }); assert.deepEqual(notifications, [{ model: 'synthetic-after', preset: null }]); assert.equal((await loadConfig(path, options)).data.agents.defaults.model, 'synthetic-after');
  } finally { await settings?.drain(); await rm(directory, { recursive: true, force: true }); }
});
