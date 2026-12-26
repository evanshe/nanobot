import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatewayLocalResources } from '../src/gateway/local-resources.ts';
import { GatewayLocalClientAssets } from '../src/gateway/local-client-assets.ts';
import { startGatewayHttp } from '../src/gateway/http.ts';
import type { ConfigObject } from '../src/config/decoder.ts';
const repository = fileURLToPath(new URL('../../../', import.meta.url));
const options = (directory: string) => ({ directory, pythonExecutable: join(repository, '.venv/bin/python'), script: join(repository, 'nanobot/cli/typescript_resources.py'), gatewayId: 'synthetic-local-gateway' });
test('actual Python local resource owner persists CRUD and denies source credentials through authenticated local HTTP', { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nb-resources-')), directory = join(root, 'private'), source = join(root, 'source'); await mkdir(source); await writeFile(join(source, 'credential'), 'SYNTHETIC_SOURCE_CREDENTIAL');
  let owner: GatewayLocalResources | undefined, gateway: Awaited<ReturnType<typeof startGatewayHttp>> | undefined;
  try {
    owner = await GatewayLocalResources.open(options(directory)); assert.deepEqual((await owner.call('snapshot')).profiles, []);
    const saved = await owner.call('save', { profile: { name: 'Synthetic loopback', host: 'synthetic@127.0.0.1', port: 22222 } }); const id = String(saved.id);
    assert.equal((saved.profiles as ConfigObject[])[0]!.ssh_config, join(directory, '.ssh/config'));
    await owner.call('rename', { id, name: 'Renamed synthetic' }); await owner.close(); owner = await GatewayLocalResources.open(options(directory));
    assert.equal(((await owner.call('snapshot')).profiles as ConfigObject[])[0]!.name, 'Renamed synthetic');
    await assert.rejects(owner.call('save', { profile: { name: 'Forbidden source', host: 'synthetic@127.0.0.1', identity_file: join(source, 'credential') } }), /local_resource_path_denied/);
    gateway = await startGatewayHttp({ secret: 'synthetic-private-bootstrap', version: '0.4.2', localResources: owner }); assert.equal((await fetch(gateway.url + '/api/remote-instances')).status, 401);
    const boot = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-private-bootstrap' } })).json() as { api_token: string }; const headers = { Authorization: `Bearer ${boot.api_token}` };
    const response = await fetch(gateway.url + '/api/remote-instances', { headers: { ...headers, Origin: gateway.url } }); assert.equal(response.status, 200); assert.deepEqual(await response.json(), await owner.call('snapshot'));
    for (const extra of [{ Origin: 'http://127.0.0.1:1' }, { 'X-Forwarded-For': '127.0.0.1' }, { Forwarded: 'for=127.0.0.1' }] as Record<string, string>[]) assert.equal((await fetch(gateway.url + '/api/remote-instances', { headers: { ...headers, ...extra } })).status, 403);
    assert.equal((await fetch(gateway.url + '/api/remote-instances?check=invalid', { headers })).status, 400); assert.deepEqual(gateway.identity.webui.capabilities, []);
    await owner.call('remove', { id }); assert.deepEqual((await owner.call('snapshot')).profiles, []); assert.equal(await readFile(join(source, 'credential'), 'utf8'), 'SYNTHETIC_SOURCE_CREDENTIAL');
    await writeFile(join(directory, 'linked'), 'synthetic-owned'); await link(join(directory, 'linked'), join(directory, 'alias')); await assert.rejects(owner.call('snapshot'), /local_resource_alias_denied/);
  } finally { await gateway?.close(); await owner?.close(); await rm(root, { recursive: true, force: true }); }
});
test('local executable assets pin installation bytes and refuse modifications', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nb-assets-')); let gateway: Awaited<ReturnType<typeof startGatewayHttp>> | undefined;
  try {
    const files: Record<string, string> = { 'index.html': '<!doctype html><script src="/assets/synthetic-a1234567.js"></script>', 'assets/synthetic-a1234567.js': 'globalThis.syntheticLocalInstallation = true;' }; await mkdir(join(root, 'assets'));
    for (const [name, bytes] of Object.entries(files)) await writeFile(join(root, name), bytes);
    const expected = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, createHash('sha256').update(bytes).digest('hex')])); const assets = await GatewayLocalClientAssets.open(root, expected);
    gateway = await startGatewayHttp({ secret: 'synthetic', version: '0.4.2', localAssets: assets }); const response = await fetch(gateway.url); assert.equal(response.status, 200); assert.equal(await response.text(), files['index.html']); assert.equal(response.headers.get('x-nanobot-ui'), 'local');
    const script = await fetch(gateway.url + '/assets/synthetic-a1234567.js'); assert.equal(await script.text(), files['assets/synthetic-a1234567.js']); assert.match(script.headers.get('cache-control')!, /immutable/); assert.equal((await fetch(gateway.url + '/assets/synthetic-a1234567.js', { method: 'HEAD' })).status, 200);
    await writeFile(join(root, 'assets/synthetic-a1234567.js'), 'changed synthetic bytes'); assert.equal((await fetch(gateway.url + '/assets/synthetic-a1234567.js')).status, 403); await assert.rejects(GatewayLocalClientAssets.open(root, expected), /identity_changed/);
  } finally { await gateway?.close(); await rm(root, { recursive: true, force: true }); }
});

test('actual local WebUI mutations reject a foreign peer replaying a retained local resource receipt', { timeout: 20000 }, async () => {
  const { createServer } = await import('node:http'), { WebSocket } = await import('ws'), { startIsolatedDevelopmentGateway } = await import('../src/gateway/development.ts'), { startInternalWebUIBridge } = await import('./gateway-webui-bridge.ts');
  const root = await mkdtemp(join(tmpdir(), 'nb-resource-wire-')), source = { configRoot: join(root, 'source-config'), stateRoot: join(root, 'source-state'), workspaceRoot: join(root, 'source-workspace') }, target = { configRoot: join(root, 'config'), stateRoot: join(root, 'state'), workspaceRoot: join(root, 'workspace') }; for (const path of Object.values(source)) await mkdir(path);
  let modelCalls = 0; const model = createServer((_request, response) => { modelCalls++; response.writeHead(500); response.end(); }); model.listen(0, '127.0.0.1'); await once(model, 'listening'); const address = model.address(); assert.ok(address && typeof address !== 'string');
  let runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined, bridge: Awaited<ReturnType<typeof startInternalWebUIBridge>> | undefined; const sockets: InstanceType<typeof WebSocket>[] = [];
  const until = async (check: () => boolean) => { const deadline = Date.now() + 5000; while (!check()) { if (Date.now() > deadline) throw new Error('local resource wire timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
  try {
    runtime = await startIsolatedDevelopmentGateway({ enabled: true, source, target, secret: 'synthetic-local', version: '0.4.2', providerBase: `http://127.0.0.1:${address.port}/v1`, model: 'synthetic', localResources: options(join(target.configRoot, 'webui')) }); bridge = await startInternalWebUIBridge(runtime);
    const connect = async (origin: string) => { const boot = await (await fetch(bridge!.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-local' } })).json() as { token: string }; const socket = new WebSocket(bridge!.url.replace('http:', 'ws:') + '/ws?token=' + boot.token, { origin }), frames: ConfigObject[] = []; sockets.push(socket); socket.on('message', bytes => frames.push(JSON.parse(bytes.toString()))); await until(() => frames.some(frame => frame.event === 'ready')); return { socket, frames }; };
    const local = await connect(bridge.url), foreign = await connect('http://127.0.0.1:1'), envelope = { type: 'webui_request', request_id: 'local-resource:save', action: 'remote.save', payload: { profile: { name: 'Synthetic saved route', host: 'synthetic@127.0.0.1', port: 22222 } } };
    local.socket.send(JSON.stringify(envelope)); await until(() => local.frames.some(frame => frame.request_id === envelope.request_id)); const saved = local.frames.find(frame => frame.request_id === envelope.request_id)!; assert.equal(saved.ok, true);
    foreign.socket.send(JSON.stringify(envelope)); await until(() => foreign.frames.some(frame => frame.request_id === envelope.request_id)); const refused = foreign.frames.find(frame => frame.request_id === envelope.request_id)!; assert.equal(refused.ok, false); assert.equal((refused.error as ConfigObject).status, 403);
    local.socket.send(JSON.stringify({ ...envelope, request_id: 'local-resource:remove', action: 'remote.remove', payload: { id: String((saved.result as ConfigObject).id) } })); await until(() => local.frames.some(frame => frame.request_id === 'local-resource:remove')); assert.equal(local.frames.find(frame => frame.request_id === 'local-resource:remove')!.ok, true); assert.equal(modelCalls, 0); assert.deepEqual(runtime.gateway.identity.webui.capabilities, []);
  } finally { for (const socket of sockets) socket.terminate(); await bridge?.close(); await runtime?.close(); model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve())); await rm(root, { recursive: true, force: true }); }
});
