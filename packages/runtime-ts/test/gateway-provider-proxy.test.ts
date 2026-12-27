import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createConnection, createServer as createSocketServer } from 'node:net';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';
import { OpenAIChatProvider } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';
import { providerProxyFixture } from './provider-proxy-fixture.ts';

async function awaitFrame<T>(condition: () => T | undefined, timeout = 5000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const found = condition();
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Provider proxy fixture timed out');
}

test('saved provider proxy uses the launch-approved route for actual conversation and catalogs', { timeout: 25000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-provider-proxy-'));
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') };
  const target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') };
  for (const path of Object.values(source)) await mkdir(path);
  let models = 0, chats = 0;
  const service = createServer((request, response) => {
    assert.equal(request.headers.authorization, 'Bearer SYNTHETIC_PROXY_PROVIDER_KEY');
    if (request.url === '/v1/models') {
      models++;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{ id: 'synthetic-proxy-model' }] }));
    } else if (request.url === '/v1/chat/completions') {
      chats++;
      response.setHeader('content-type', 'text/event-stream');
      response.end('data: {"choices":[{"delta":{"content":"synthetic proxied reply"},"finish_reason":"stop"}]}\n\n');
    } else { response.writeHead(500); response.end(); }
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const address = service.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const proxy = await providerProxyFixture(origin);
  let runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined, bridge: Awaited<ReturnType<typeof startInternalWebUIBridge>> | undefined, socket: WebSocket | undefined;
  try {
    runtime = await startIsolatedDevelopmentGateway({ enabled: true, source, target, registeredProviders: true, providerProxyFixture: proxy.url, additionalProviders: [{ providerBase: origin + '/second', apiKey: 'SYNTHETIC_SECOND_KEY' }], secret: 'synthetic-proxy-gateway', version: '0.4.2', providerBase: origin + '/v1', apiKey: 'SYNTHETIC_PROXY_PROVIDER_KEY', model: 'synthetic-proxy-model' });
    bridge = await startInternalWebUIBridge(runtime);
    const auth = await (await fetch(bridge.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-proxy-gateway' } })).json();
    const frames: ConfigObject[] = [];
    socket = new WebSocket(bridge.url.replace('http:', 'ws:') + '/ws?token=' + auth.token);
    socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
    await awaitFrame(() => frames.find(frame => frame.event === 'ready'));
    const send = (event: ConfigObject) => socket!.send(JSON.stringify(event));
    async function settings(id: string, action: string, payload: ConfigObject, success = true) {
      send({ type: 'webui_request', request_id: id, action, payload });
      const frame = await awaitFrame(() => frames.find(item => item.request_id === id));
      assert.equal(frame.ok, success, JSON.stringify(frame.error));
      return frame;
    }
    await settings('proxy:url', 'settings.runtime_config.update', { values: { 'network.proxy': proxy.url } });
    await settings('proxy:provider', 'settings.provider.update', { provider: 'openai', use_proxy: true });
    const inactive = await settings('proxy:inactive', 'settings.provider.create', { name: 'Inactive catalog', api_base: origin + '/v1', api_key: 'SYNTHETIC_PROXY_PROVIDER_KEY' });
    const providerName = String((inactive.result as ConfigObject).created_provider);
    assert.match(providerName, /^custom-/u);
    await settings('proxy:move', 'settings.provider.update', { provider: providerName, api_base: origin + '/second' });
    const inactiveCatalog = () => fetch(bridge!.url + '/api/settings/provider-models?provider=' + providerName, { headers: { Authorization: 'Bearer ' + auth.api_token } });
    assert.equal((await inactiveCatalog()).status, 501);
    await settings('proxy:inactive-route', 'settings.provider.update', { provider: providerName, use_proxy: true });
    assert.equal((await inactiveCatalog()).status, 501);
    assert.equal(models, 0);
    assert.equal(proxy.paths.length, 0);
    const rawConfig = await readFile(join(target.configRoot, 'config.json'), 'utf8');
    await settings('proxy:foreign', 'settings.runtime_config.update', { values: { 'network.proxy': 'http://127.0.0.1:1' } }, false);
    assert.equal(await readFile(join(target.configRoot, 'config.json'), 'utf8'), rawConfig);
    const catalog = await (await fetch(bridge.url + '/api/settings/provider-models?provider=openai', { headers: { Authorization: 'Bearer ' + auth.api_token } })).json();
    assert.equal(catalog.models[0].id, 'synthetic-proxy-model');
    send({ type: 'new_chat' });
    const attached = await awaitFrame(() => frames.find(frame => frame.event === 'attached'));
    send({ type: 'message', chat_id: attached.chat_id, turn_id: 'proxy:turn', content: 'synthetic proxied input', webui: true });
    await awaitFrame(() => frames.find(frame => frame.turn_id === 'proxy:turn' && frame.event === 'turn_end'));
    assert.equal(chats, 1);
    assert.equal(models, 1);
    assert.deepEqual(proxy.paths.map(value => value.path), ['/v1/models', '/v1/chat/completions']);
    assert.ok(frames.some(frame => JSON.stringify(frame).includes('synthetic proxied reply')));
    assert.doesNotMatch(JSON.stringify(frames), /SYNTHETIC_PROXY_PROVIDER_KEY/u);
    await proxy.close();
    send({ type: 'message', chat_id: attached.chat_id, turn_id: 'proxy:closed', content: 'proxy must not fall back direct', webui: true });
    await awaitFrame(() => frames.find(frame => frame.turn_id === 'proxy:closed' && frame.event === 'turn_end'), 12000);
    assert.equal(chats, 1);
  } finally {
    socket?.terminate();
    await bridge?.close();
    await runtime?.close();
    await proxy.close();
    service.closeAllConnections();
    await new Promise<void>(resolve => service.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('model transport supports an explicitly configured SOCKS5 proxy without direct failover', { timeout: 10000 }, async () => {
  const service = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: 'synthetic socks reply' }, finish_reason: 'stop' }] }));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const target = service.address();
  assert.ok(target && typeof target !== 'string');
  let connected = 0;
  const socks = createSocketServer(socket => {
    socket.once('data', greeting => {
      try {
        assert.equal(greeting[0], 5);
        assert.ok(greeting.includes(0));
        socket.write(Buffer.from([5, 0]));
        socket.once('data', message => {
          try {
            assert.deepEqual([...message.subarray(0, 8)], [5, 1, 0, 1, 127, 0, 0, 1]);
            assert.equal(message.readUInt16BE(8), target.port);
            connected++;
            const upstream = createConnection({ host: '127.0.0.1', port: target.port });
            upstream.once('connect', () => {
              socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
              upstream.pipe(socket).pipe(upstream);
            });
            socket.once('close', () => upstream.destroy());
            upstream.once('error', () => socket.destroy());
          } catch (error) { socket.destroy(error as Error); }
        });
      } catch (error) { socket.destroy(error as Error); }
    });
    socket.on('error', () => {});
  });
  socks.listen(0, '127.0.0.1');
  await once(socks, 'listening');
  const router = socks.address();
  assert.ok(router && typeof router !== 'string');
  const model = new OpenAIChatProvider({ apiBase: `http://127.0.0.1:${target.port}/v1`, proxy: `socks5://127.0.0.1:${router.port}` });
  try {
    assert.equal((await model.chat({ messages: [{ role: 'user', content: 'synthetic' }] })).content, 'synthetic socks reply');
    assert.equal(connected, 1);
  } finally {
    await model.close();
    await new Promise<void>(resolve => socks.close(() => resolve()));
    service.closeAllConnections();
    await new Promise<void>(resolve => service.close(() => resolve()));
  }
});
