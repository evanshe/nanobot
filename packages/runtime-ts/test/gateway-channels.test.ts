import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';

async function until<T>(read: () => T | undefined): Promise<T> {
  for (let index = 0; index < 160; index++) {
    const value = read();
    if (value !== undefined) return value;
    await delay(50);
  }
  assert.fail('Timed out waiting for the external channel');
}

test('Signal connects through its real SSE and JSON-RPC adapter, enforces permission, retains model history and cancels a running turn', { timeout: 40000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-ts-channels-'));
  const streams: ServerResponse[] = [], messages: { role: string; content: string }[][] = [], deliveries: { message: string; recipient: string[] }[] = [];
  let blocked = false, cancelled = false;
  const server = createServer(async (request, response) => {
    if (request.url === '/api/v1/check') return response.end('ok');
    if (request.url === '/api/v1/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(':\n\n');
      streams.push(response);
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const value = JSON.parse(body);
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/v1/rpc') {
      if (value.method === 'send') deliveries.push(value.params);
      return response.end(JSON.stringify({ jsonrpc: '2.0', id: value.id, result: { timestamp: Date.now() } }));
    }
    messages.push(value.messages);
    if (blocked) {
      response.on('close', () => { cancelled = true; });
      return;
    }
    const content = `Reply ${messages.length}`;
    if (value.stream) {
      response.setHeader('Content-Type', 'text/event-stream');
      const reply = { id: 'synthetic-answer', model: 'channel-model', choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] };
      return response.end('data: ' + JSON.stringify(reply) + '\n\ndata: [DONE]\n\n');
    }
    return response.end(JSON.stringify({ id: 'synthetic-answer', model: 'channel-model', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const roots = (which: string) => ({ configRoot: join(root, which, 'config'), stateRoot: join(root, which, 'state'), workspaceRoot: join(root, which, 'workspace') });
  const allowed = '+15550000001', denied = '+15550000002';
  const options = {
    enabled: true, source: roots('source'), target: roots('target'), secret: 'channel-test-secret',
    version: 'signal-test', providerBase: `http://127.0.0.1:${address.port}/model`, model: 'channel-model',
    channelFixture: { python: fileURLToPath(new URL('../../../.venv/bin/python', import.meta.url)), grants: { signal: { enabled: true, phoneNumber: '+15550000000', daemonHost: '127.0.0.1', daemonPort: address.port, dm: { allowFrom: [allowed] } } } },
  };
  let runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined;
  function inbound(stream: ServerResponse, sender: string, text: string) {
    stream.write('data: ' + JSON.stringify({ envelope: { sourceNumber: sender, dataMessage: { message: text, timestamp: Date.now() } } }) + '\n\n');
  }
  try {
    runtime = await startIsolatedDevelopmentGateway(options);
    const stream = await until(() => streams[0]);
    inbound(stream, denied, 'Denied prompt');
    const pairing = await until(() => deliveries[0]);
    assert.match(pairing.message, /pair/i);
    assert.deepEqual(pairing.recipient, [denied]);
    assert.equal(messages.length, 0);

    inbound(stream, allowed, 'First channel prompt');
    assert.equal((await until(() => deliveries.find(item => item.message === 'Reply 1'))).recipient[0], allowed);
    assert.ok(messages[0].some(row => row.role === 'user' && row.content.includes('First channel prompt')));
    await runtime.close();
    runtime = await startIsolatedDevelopmentGateway(options);
    const reconnected = await until(() => streams[1]);
    inbound(reconnected, allowed, 'Second channel prompt');
    await until(() => deliveries.find(item => item.message === 'Reply 2'));
    assert.ok(messages[1].some(row => row.role === 'user' && row.content.includes('First channel prompt')));
    assert.ok(messages[1].some(row => row.role === 'assistant' && row.content === 'Reply 1'));

    blocked = true;
    inbound(reconnected, allowed, 'Cancel this prompt');
    await until(() => messages[2]);
    inbound(reconnected, allowed, '/stop');
    await until(() => cancelled || undefined);
    await until(() => deliveries.find(item => /stopped/i.test(item.message)));
  } finally {
    await runtime?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('Mattermost routes a group thread through WebSocket ingress, streaming and thread-scoped REST delivery', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-ts-mattermost-'));
  const messages: { role: string; content: string }[][] = [], deliveries: { channel_id: string; root_id?: string; message: string }[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += part;
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/v4/users/me') return response.end(JSON.stringify({ id: 'fixture-bot', username: 'fixture' }));
    if (request.url === '/api/v4/reactions' || request.url?.includes('/reactions/')) return response.end('{}');
    if (request.url === '/api/v4/posts' || request.url?.startsWith('/api/v4/posts/')) {
      if (body && request.method !== 'DELETE') deliveries.push(JSON.parse(body));
      return response.end(JSON.stringify({ id: 'assistant-post-' + deliveries.length, posts: {}, order: [] }));
    }
    assert.match(request.url ?? '', /^\/model/);
    const wire = JSON.parse(body);
    messages.push(wire.messages);
    const content = `Thread answer ${messages.length}`;
    if (wire.stream) {
      response.setHeader('Content-Type', 'text/event-stream');
      return response.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    }
    response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
  });
  const broker = new WebSocketServer({ server, path: '/api/v4/websocket' });
  const sockets: WebSocket[] = [];
  broker.on('connection', (peer, request) => {
    assert.equal(request.headers.authorization, 'Bearer SYNTHETIC_MATTERMOST_TOKEN');
    sockets.push(peer);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const roots = (which: string) => ({ configRoot: join(root, which, 'config'), stateRoot: join(root, which, 'state'), workspaceRoot: join(root, which, 'workspace') });
  const origin = `http://127.0.0.1:${address.port}`;
  const runtime = await startIsolatedDevelopmentGateway({
    enabled: true, source: roots('source'), target: roots('target'), secret: 'mattermost-test-secret',
    version: 'mattermost-test', providerBase: origin + '/model', model: 'mattermost-model',
    channelFixture: { python: fileURLToPath(new URL('../../../.venv/bin/python', import.meta.url)), grants: {
      mattermost: { enabled: true, serverUrl: origin, token: 'SYNTHETIC_MATTERMOST_TOKEN', groupAllowFrom: ['test-group'], groupPolicy: 'allowlist', includeThreadContext: false, streaming: true },
    } },
  });
  function post(peer: WebSocket, id: string, message: string, thread = '', chat = 'test-group') {
    peer.send(JSON.stringify({ event: 'posted', data: { channel_type: 'O', post: { id, channel_id: chat, user_id: 'member', root_id: thread, message } } }));
  }
  try {
    const peer = await until(() => sockets[0]);
    post(peer, 'denied-root', 'Denied input', '', 'other-group');
    post(peer, 'root', 'Thread first');
    const first = await until(() => deliveries.find(item => item.message.includes('Thread answer 1')));
    assert.equal(first.channel_id, 'test-group');
    assert.equal(first.root_id, 'root');
    assert.equal(messages.length, 1);

    peer.terminate();
    const next = await until(() => sockets[1]);
    post(next, 'followup', 'Thread followup', 'root');
    const followup = await until(() => deliveries.find(item => item.message.includes('Thread answer 2')));
    assert.equal(followup.root_id, 'root');
    assert.ok(messages[1].some(item => item.role === 'user' && String(item.content).includes('Thread first')));
    assert.ok(messages[1].some(item => item.role === 'assistant' && String(item.content).includes('Thread answer 1')));
  } finally {
    await runtime.close();
    for (const peer of broker.clients) peer.terminate();
    await new Promise<void>(resolve => broker.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
