import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { channelGrants } from '../src/gateway/channel-access.ts';
import { AgentLoop } from '../src/agent/loop.ts';
import type { AgentRuntime } from '../src/agent/loop.ts';
import { ContextBuilder } from '../src/agent/context.ts';
import { MessageBus } from '../src/bus/index.ts';
import { GatewayChannels } from '../src/gateway/channels.ts';
import type { GatewayChannelCommands } from '../src/gateway/channel-commands.ts';
import { GatewayChannelDelivery } from '../src/gateway/channel-delivery.ts';
import { GatewayChat } from '../src/gateway/chat.ts';
import { GatewayCron } from '../src/gateway/cron.ts';
import { AutomationStorage } from '../src/gateway/automation-storage.ts';
import { openSessionStore } from '../src/session/open.ts';
import type { ChatResponse } from '../src/provider/chat.ts';

test('channel grants reject coerced Teams auth, nonlocal MoChat sockets and duplicate Feishu IDs', () => {
  for (const key of ['validateInboundAuth', 'validate_inbound_auth']) {
    for (const value of [false, 'false', 0, null]) {
      assert.throws(() => channelGrants({ msteams: { enabled: true, host: '127.0.0.1', [key]: value } }, false), /authenticated ingress/);
    }
    assert.ok(channelGrants({ msteams: { enabled: true, host: '127.0.0.1', [key]: true } }, false).msteams);
  }
  for (const key of ['socketUrl', 'socket_url']) {
    const mochat = { enabled: true, baseUrl: 'http://127.0.0.1:12345', [key]: 'https://synthetic.invalid:12345' };
    assert.throws(() => channelGrants({ mochat }, true), /explicit local fixtures/);
    assert.ok(channelGrants({ mochat: { ...mochat, [key]: 'http://127.0.0.1:12346' } }, true).mochat);
  }
  for (const instances of [[{ id: 'default' }, { instance_id: ' default ' }], [{ instanceId: 'assistant-2' }, {}]]) {
    assert.throws(() => channelGrants({ feishu: { enabled: true, instances } }, false), /duplicate Feishu/);
  }
});

async function until<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (let index = 0; index < 160; index++) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(50);
  }
  assert.fail('Timed out waiting for the external channel');
}

test('channel backpressure preserves terminal frames and scheduled delivery identity', { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-ts-channel-pressure-'));
  const records = join(root, 'frames.jsonl'), release = join(root, 'release'), worker = join(root, 'synthetic-adapter');
  const source = [
    '#!' + process.execPath,
    "const { appendFileSync, existsSync } = require('node:fs');",
    "const { createInterface } = require('node:readline');",
    "const { setTimeout: delay } = require('node:timers/promises');",
    "const reply = frame => process.stdout.write(JSON.stringify(frame) + '\\n');",
    "(async () => {",
    "  for await (const line of createInterface({input: process.stdin})) {",
    "    const frame = JSON.parse(line);",
    "    if (frame.kind === 'stop') break;",
    "    if (frame.kind === 'start') reply({kind: 'status', states: {weixin: 'running'}});",
    "    if (frame.kind !== 'send') continue;",
    "    appendFileSync(" + JSON.stringify(records) + ", JSON.stringify(frame.message) + '\\n');",
    "    while (!existsSync(" + JSON.stringify(release) + ")) await delay(10);",
    "    reply({kind: 'delivered', id: frame.id, outcome: 'sent'});",
    "  }",
    "})().catch(() => { process.exitCode = 1; });",
  ].join('\n') + '\n';
  await writeFile(worker, source, { mode: 0o700 });
  const bus = new MessageBus<AgentRuntime>();
  const inboundIsUnexpected = new Proxy({}, { get() { assert.fail('The outbound fixture issued an unexpected inbound turn'); } });
  const channels = new GatewayChannels({ weixin: { enabled: true } }, {
    python: worker, directory: root, workspace: root, connects: [], policy: {}, toolHintMaxLength: 200, sendMaxRetries: 1,
    bus, loop: inboundIsUnexpected as AgentLoop, commands: inboundIsUnexpected as GatewayChannelCommands,
    authorizeMedia: async () => {}, transcribe: async () => '',
  });
  const message = { channel: 'weixin', chatId: 'fixture', metadata: {} };
  try {
    await until(() => channels.state('weixin') === 'running' ? true : undefined);
    for (let index = 0; index < 256; index++) {
      const content = 'delta-' + index;
      await bus.publishOutbound({ ...message, content, event: { kind: 'stream_delta', content } });
    }
    await until(async () => (await readFile(records, 'utf8').catch(() => '')) ? true : undefined);
    let settled = false;
    const terminal = bus.publishOutbound({ ...message, content: 'terminal', event: { kind: 'stream_end', content: 'terminal' } });
    const final = bus.publishOutbound({ ...message, content: 'final' });
    const pending = Promise.all([terminal, final]).then(() => { settled = true; });
    await bus.publishOutbound({ ...message, content: 'unnecessary progress', event: { kind: 'progress', content: 'unnecessary progress' } });
    assert.equal(settled, false);
    await writeFile(release, '');
    await pending;
    const signal = new AbortController().signal;
    assert.equal(await channels.deliver({ ...message, content: 'scheduled', deliveryId: 'cron:fixture', delivery: {
      runId: 'cron:fixture', sessionKey: 'weixin:fixture', sessionGeneration: 'scheduled-generation',
    } }, signal, async () => true), true);
    const frames = (await readFile(records, 'utf8')).trim().split('\n').map(row => JSON.parse(row));
    assert.deepEqual(frames.map(row => row.content), [...Array.from({ length: 256 }, (_, index) => 'delta-' + index), 'terminal', 'final', 'scheduled']);
    assert.equal(frames.at(-3).event.kind, 'stream_end');
    assert.equal(frames.at(-1).delivery_id, 'cron:fixture');
  } finally {
    await writeFile(release, '');
    await channels.close();
    await rm(root, { recursive: true, force: true });
  }
});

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

test('all bundled external channel SDK boundaries execute a TypeScript turn and deliver back to their own adapter', { timeout: 100000 }, async () => {
  const { chmod, readFile, writeFile } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'nanobot-ts-channel-adapters-'));
  const platform = ['dingtalk', 'discord', 'email', 'feishu', 'linear', 'matrix', 'mattermost', 'mochat', 'msteams', 'napcat', 'qq', 'signal', 'slack', 'telegram', 'wecom', 'weixin', 'whatsapp', 'whatsapp_agent'];
  const expected = [...platform, 'feishu.second'], inputs = new Map(expected.map((channel, index) => [channel, [{ id: index + 1, content: 'Synthetic channel ' + channel, sender: 42 }]]));
  for (const channel of ['telegram', 'discord', 'feishu', 'feishu.second']) inputs.get(channel)!.unshift({ id: 100, content: 'Permission must reject this sender', sender: 43 });
  const deliveries = new Map<string, { destination: string; text: string; metadata: unknown }>();
  const requests = new Set<string>();
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1');
    response.setHeader('Content-Type', 'application/json');
    if (path.pathname === '/sdk/inbound') return response.end(JSON.stringify(inputs.get(path.searchParams.get('channel') ?? '')?.shift() ?? null));
    let body = '';
    for await (const part of request) body += part;
    const value = JSON.parse(body);
    if (path.pathname === '/sdk/outbound') {
      if (value.text.includes('Model receipt')) deliveries.set(value.channel, value);
      return response.end('{}');
    }
    if (path.pathname === '/api/claw/sessions/send') {
      assert.equal(request.headers['x-claw-token'], 'SYNTHETIC_MOCHAT_TOKEN');
      if (value.content.includes('Model receipt')) deliveries.set('mochat', { destination: value.sessionId, text: value.content, metadata: {} });
      return response.end('{"code":200,"data":{}}');
    }
    if (path.pathname === '/api/claw/sessions/watch') {
      assert.equal(request.headers['x-claw-token'], 'SYNTHETIC_MOCHAT_TOKEN');
      await delay(100);
      const input = !socketSubscribed && Number(value.cursor) > 0 ? inputs.get('mochat')!.shift() : undefined;
      return response.end(JSON.stringify({ sessionId: 'session_fixture', cursor: input ? 2 : Math.max(1, Number(value.cursor)), events: input ? [
        { type: 'message.add', seq: 2, payload: { author: 'fixture-user', content: input.content, messageId: String(input.id) } },
      ] : [] }));
    }
    assert.match(path.pathname, /^\/model/);
    const user = value.messages.filter((item: { role: string }) => item.role === 'user').at(-1);
    const marker = /Synthetic channel ([a-z._]+)/.exec(String(user?.content));
    assert.ok(marker, JSON.stringify(user));
    requests.add(marker[1]);
    const content = 'Model receipt ' + marker[1];
    if (value.stream) {
      response.setHeader('Content-Type', 'text/event-stream');
      return response.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    }
    response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
  });
  let socketSubscribed = false;
  const engine = new WebSocketServer({ server, path: '/socket.io/' });
  engine.on('connection', socket => {
    socket.send('0' + JSON.stringify({ sid: 'local-engine-id', upgrades: [], pingInterval: 25000, pingTimeout: 10000, maxPayload: 1000000 }));
    socket.on('message', bytes => {
      const packet = bytes.toString();
      if (packet.startsWith('40')) {
        assert.deepEqual(JSON.parse(packet.slice(2)), { token: 'SYNTHETIC_MOCHAT_TOKEN' });
        socket.send('40{"sid":"local-session-id"}');
        return;
      }
      const ack = /^42(\d+)(\[.+\])$/.exec(packet);
      if (!ack) return;
      const [method, options] = JSON.parse(ack[2]);
      assert.equal(method, 'com.claw.im.subscribeSessions');
      assert.deepEqual(options.sessionIds, ['session_fixture']);
      socketSubscribed = true;
      socket.send('43' + ack[1] + JSON.stringify([{ result: true, data: [{ sessionId: 'session_fixture', cursor: 1, events: [] }] }]));
      void (async () => {
        const cursor = join(root, 'target/config/mochat/session_cursors.json');
        for (let attempt = 0; attempt < 150 && socket.readyState === 1; attempt++) {
          const saved = await readFile(cursor, 'utf8').then(text => JSON.parse(text), () => null);
          if (saved?.cursors?.session_fixture === 1) {
            const input = inputs.get('mochat')!.shift();
            if (input) socket.send('42' + JSON.stringify(['claw.session.events', { sessionId: 'session_fixture', cursor: 2, events: [
              { type: 'message.add', seq: 2, payload: { author: 'fixture-user', content: input.content, messageId: String(input.id) } },
            ] }]));
            break;
          }
          await delay(50);
        }
      })().catch(() => socket.terminate());
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`, python = join(root, 'python-fixture');
  const binary = fileURLToPath(new URL('../../../.venv/bin/python', import.meta.url));
  const script = fileURLToPath(new URL('./gateway-channel-adapters-fixture.py', import.meta.url));
  await writeFile(python, `#!/bin/sh\nshift 3\nexec "${binary}" -IB "${script}" "${origin}" "$@"\n`);
  await chmod(python, 0o700);
  const roots = (which: string) => ({ configRoot: join(root, which, 'config'), stateRoot: join(root, which, 'state'), workspaceRoot: join(root, which, 'workspace') });
  const grants = Object.fromEntries(platform.map(channel => [channel, { enabled: true, allowFrom: ['*'], sendProgress: false, sendToolHints: false, showReasoning: false, streaming: false }]));
  Object.assign(grants.mochat, { baseUrl: origin, socketDisableMsgpack: true, clawToken: 'SYNTHETIC_MOCHAT_TOKEN', sessions: ['session_fixture'] });
  Object.assign(grants.linear, { host: '127.0.0.1' });
  Object.assign(grants.msteams, { host: '127.0.0.1' });
  Object.assign(grants.discord, { allowFrom: ['42'], groupPolicy: 'open' });
  Object.assign(grants.telegram, { allowFrom: ['42'], richMessages: false, replyToMessage: true });
  Object.assign(grants.feishu, { allowFrom: ['ou_synthetic'], groupPolicy: 'open', topicIsolation: true, replyToMessage: true, instances: [
    { id: 'default', appId: 'cli_synthetic_first', appSecret: 'synthetic-first' },
    { id: 'second', appId: 'cli_synthetic_second', appSecret: 'synthetic-second' },
  ] });
  const runtime = await startIsolatedDevelopmentGateway({
    enabled: true, source: roots('source'), target: roots('target'), secret: 'sdk-fixture-secret',
    version: 'channel-sdk-test', providerBase: origin + '/model', model: 'channel-sdk-model',
    channelFixture: { python, grants, adapterBoundary: true },
  });
  try {
    for (let attempt = 0; attempt < 850 && deliveries.size !== expected.length; attempt++) await delay(50);
    assert.deepEqual([...deliveries.keys()].sort(), expected.sort());
    assert.deepEqual([...requests].sort(), expected);
    for (const [channel, delivery] of deliveries) assert.match(delivery.text, new RegExp('Model receipt ' + channel.replace('.', '\\.')));
    assert.equal(deliveries.get('telegram')?.destination, '42');
    assert.equal(deliveries.get('discord')?.destination, '456');
    assert.equal(deliveries.get('mochat')?.destination, 'session_fixture');
    assert.equal(socketSubscribed, true);
    assert.equal(deliveries.get('feishu')?.destination, 'om_4');
    assert.equal(deliveries.get('feishu.second')?.destination, 'om_19');
  } finally {
    await runtime.close();
    for (const socket of engine.clients) socket.terminate();
    await new Promise<void>(resolve => engine.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('sixteen Cron jobs queued behind one Signal turn leave execution capacity for ready WebSocket Cron', { timeout: 35000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-external-cron-capacity-'));
  const workspace = join(root, 'workspace');
  const sessions = await openSessionStore({ workspace, sessionsRoot: join(root, 'sessions') });
  const files = new AutomationStorage(join(root, 'config'), workspace, async () => {});
  const bus = new MessageBus<AgentRuntime>(), inputs: string[] = [], delivered: string[] = [];
  const recipient = '+15550000001', externalKey = 'signal:' + recipient, webKey = 'websocket:ready-cron';
  let start!: () => void, release!: () => void;
  const blocking = new Promise<void>(resolve => { start = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (request, response) => {
    if (request.url === '/api/v1/check') { response.end('ok'); return; }
    if (request.url === '/api/v1/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(':\n\n');
      return;
    }
    const chunks = [];
    for await (const piece of request) chunks.push(piece);
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    if (rpc.method === 'send') delivered.push(rpc.params.message);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { timestamp: Date.now() } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const loop = new AgentLoop({ state: sessions.state, bus, context: new ContextBuilder(workspace), dataDirectory: join(root, 'data'),
    tools: { definitions: [], validate: () => [], execute: async () => ({ status: 'error', content: 'Unexpected tool' }) },
    runtimeForSession: async () => ({ runtimeId: 'fixture', modelName: 'fixture', maxTokens: 128, contextWindowTokens: 10_000,
      temperature: 0, model: { chatStream: async request => {
        const content = String(request.messages.at(-1)?.content);
        inputs.push(content);
        if (content === 'Block the Signal session') { start(); await released; }
        const answer: ChatResponse = { content: 'Finished ' + content, tool_calls: [], reasoning_content: null, finish_reason: 'stop', usage: null };
        return answer;
      } } }),
  });
  const grants = channelGrants({ signal: { enabled: true, phoneNumber: '+15550000000', daemonHost: '127.0.0.1',
    daemonPort: address.port, dm: { allowFrom: [recipient] } } }, true);
  const channels = new GatewayChannels(grants, { python: fileURLToPath(new URL('../../../.venv/bin/python', import.meta.url)), directory: root,
    workspace, connects: [], policy: { sendProgress: false, sendToolHints: false, showReasoning: false, showCompactionNotices: false },
    toolHintMaxLength: 200, sendMaxRetries: 1, bus, loop,
    commands: {} as GatewayChannelCommands, authorizeMedia: async () => {}, transcribe: async () => '' });
  const external = new GatewayChannelDelivery(channels, sessions.state, loop, bus);
  const chat = new GatewayChat(loop, sessions.state, bus);
  const cron = new GatewayCron(files, bus.admission, (turn, signal) => turn.destination ?
    external.submit(turn, signal) : chat.submitAutomation(turn, signal),
  text => text, async key => (await sessions.state.readHeader(key))?.generation ?? null, Date.now, name => channels.hasActive(name));
  try {
    await until(() => channels.state('signal') === 'running' ? true : undefined);
    const signalSession = await sessions.state.get(externalKey), webSession = await sessions.state.get(webKey);
    const ordinary = loop.processDirect('Block the Signal session', { channel: 'signal', chatId: recipient, sessionKey: externalKey });
    await blocking;
    const job = (id: string, bound: typeof signalSession, channel: string, chatId: string) => ({
      id, name: id, enabled: true, schedule: { kind: 'every', everyMs: 90_000 },
      payload: { kind: 'agent_turn', message: id, sessionKey: bound.key, sessionGeneration: bound.generation,
        originChannel: channel, originChatId: chatId, originMetadata: { _typescript_channel_delivery: channel === 'signal' } },
    });
    const signalJobs = Array.from({ length: 16 }, (_, index) => job('signal-cron-' + index, signalSession, 'signal', recipient));
    const ready = job('web-cron-ready', webSession, 'websocket', 'ready-cron');
    await files.write(join(files.cronRoot, 'jobs.json'), { version: 1, jobs: [...signalJobs, ready] });
    await cron.start();
    await files.cronTransaction(async (jobs, save) => {
      for (const externalJob of jobs.slice(0, 16)) await cron.run(externalJob, jobs, save, externalJob.id);
    });
    await files.cronTransaction(async (jobs, save) => { await cron.run(jobs[16], jobs, save, ready.id); });
    await until(() => files.cronTransaction(async jobs => jobs[16].state.last_status === 'ok' ? true : undefined));
    assert.deepEqual(inputs, ['Block the Signal session', ready.id]);
    assert.deepEqual(delivered, []);
    release();
    await ordinary;
    await until(() => delivered.length === 16 ? true : undefined);
    assert.deepEqual(delivered, signalJobs.map(job => 'Finished ' + job.id));
    assert.equal(inputs.length, 18);
  } finally {
    release();
    await cron.close();
    await chat.close();
    await channels.close();
    await loop.close();
    await files.close();
    await sessions.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { force: true, recursive: true });
  }
});
