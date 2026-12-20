import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { AgentLoop, ContextBuilder, MessageBus, GatewayChat, openSessionStore } from '@nanobot/runtime';
import type { AgentRuntime, ConfigObject } from '@nanobot/runtime';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';
const until = async (check: () => boolean) => { const deadline = Date.now() + 6000; while (!check()) { if (Date.now() > deadline) throw new Error('subscription condition timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
test('rejected ordinary chat/model/help/new requests never subscribe to hidden WebUI drafts', { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-subscription-wire-')), source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') }; for (const path of Object.values(source)) await mkdir(path);
  let calls = 0; const provider = createServer((_request, response) => { calls++; response.writeHead(500); response.end(); }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); const address = provider.address(); assert.ok(address && typeof address !== 'string');
  const sockets: WebSocket[] = []; let runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined, bridge: Awaited<ReturnType<typeof startInternalWebUIBridge>> | undefined;
  try {
    runtime = await startIsolatedDevelopmentGateway({ enabled: true, source, target, secret: 'synthetic', version: '0.4.2', model: 'synthetic-model', providerBase: `http://127.0.0.1:${address.port}/v1` }); bridge = await startInternalWebUIBridge(runtime);
    const connect = async (webui: boolean) => { const base = webui ? bridge!.url : runtime!.gateway.url, credentials = await (await fetch(base + (webui ? '/webui/bootstrap' : '/auth/token'), { headers: { Authorization: 'Bearer synthetic' } })).json(), socket = new WebSocket(base.replace('http:', 'ws:') + '/ws?token=' + credentials.token), frames: ConfigObject[] = []; sockets.push(socket); socket.on('message', bytes => frames.push(JSON.parse(bytes.toString()))); await until(() => frames.some(frame => frame.event === 'ready')); return { frames, send(frame: ConfigObject) { socket.send(JSON.stringify(frame)); } }; };
    const owner = await connect(true), ordinary = await connect(false);
    for (const [index, content] of ['synthetic private draft prompt', '/model', '/help', '/new'].entries()) {
      const request = 'subscription:create:' + index; owner.send({ type: 'new_chat', request_id: request }); await until(() => owner.frames.some(frame => frame.event === 'attached' && frame.request_id === request)); const chat = String(owner.frames.find(frame => frame.event === 'attached' && frame.request_id === request)!.chat_id);
      const control = async (suffix: string) => { const turn = 'webui-system:subscription:' + index + ':' + suffix; owner.send({ type: 'message', chat_id: chat, turn_id: turn, content: '/model', webui: true }); await until(() => owner.frames.some(frame => frame.event === 'turn_end' && frame.turn_id === turn)); };
      await control('initial'); const denied = 'subscription:denied:' + index; ordinary.send({ type: 'message', chat_id: chat, turn_id: denied, content, webui: true }); await until(() => ordinary.frames.some(frame => frame.event === 'error' && frame.turn_id === denied));
      await control('still-hidden'); const promoted = 'subscription:promote:' + index; owner.send({ type: 'message', chat_id: chat, turn_id: promoted, content: '/help', webui: true }); await until(() => owner.frames.some(frame => frame.event === 'turn_end' && frame.turn_id === promoted));
      // An attach response is an ordering barrier on the refused peer's real socket.
      ordinary.send({ type: 'attach', chat_id: chat }); await until(() => ordinary.frames.some(frame => frame.event === 'attached' && frame.chat_id === chat)); assert.deepEqual(ordinary.frames.filter(frame => frame.chat_id === chat && frame.event !== 'attached' && frame.event !== 'error' && frame.event !== 'goal_state' && !(frame.event === 'session_updated' && frame.scope === 'thread')), [], 'a refused request must not leave a room subscription');
      const permitted = 'subscription:permitted:' + index; owner.send({ type: 'message', chat_id: chat, turn_id: permitted, content: '/help', webui: true }); await until(() => ordinary.frames.some(frame => frame.event === 'turn_end' && frame.turn_id === permitted)); assert.ok(ordinary.frames.some(frame => frame.event === 'message' && frame.turn_id === permitted));
    }
    assert.equal(calls, 0); assert.deepEqual(runtime.gateway.identity.webui.capabilities, []);
  } finally { for (const socket of sockets) socket.terminate(); await bridge?.close(); await runtime?.close(); provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});

test('disconnect during durable input admission cannot restore the retired peer subscription', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-subscription-disconnect-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin'); await mkdir(workspace); await mkdir(builtin); const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'state') }), bus = new MessageBus<AgentRuntime>(); let calls = 0;
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', maxTokens: 32, temperature: 0, contextWindowTokens: 10000, model: { chatStream: async () => { calls++; return { content: 'synthetic committed answer', finish_reason: 'stop', reasoning_content: null, tool_calls: [], usage: null }; } } }) }), chat = new GatewayChat(loop, store.state, bus);
  let entered!: () => void, release!: () => void; const reached = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; }), original = store.state.prepareInput.bind(store.state); store.state.prepareInput = async (...args: Parameters<typeof original>) => { await original(...args); entered(); await gate; };
  const frames: ConfigObject[] = [], peer = { send(frame: ConfigObject) { frames.push(frame); } }, observerFrames: ConfigObject[] = [], observer = { send(frame: ConfigObject) { observerFrames.push(frame); } }, id = 'subscription-disconnect', key = 'websocket:' + id;
  try {
    const task = chat.dispatch(peer, 'synthetic', id, { type: 'message', content: 'synthetic durable prompt', turn_id: 'subscription:held' }); await reached; chat.detach(peer); release(); await task;
    assert.equal(calls, 1); assert.equal(frames.some(frame => ['message', 'turn_end', 'delta', 'model_request'].includes(String(frame.event))), false); assert.equal((await store.state.read(key))!.messages.length, 2); const originalHeader = store.state.readHeader.bind(store.state); let reading!: () => void, resume!: () => void; const headerReached = new Promise<void>(resolve => { reading = resolve; }), headerGate = new Promise<void>(resolve => { resume = resolve; }); store.state.readHeader = async (...args: Parameters<typeof originalHeader>) => { const header = await originalHeader(...args); reading(); await headerGate; return header; };
    const lateFrames: ConfigObject[] = [], latePeer = { send(frame: ConfigObject) { lateFrames.push(frame); } }, attaching = chat.dispatch(latePeer, 'synthetic', id, { type: 'attach' }), rejected = assert.rejects(attaching, /connection is closed/); await headerReached; chat.detach(latePeer); resume(); await rejected; store.state.readHeader = originalHeader; assert.deepEqual(lateFrames, []);
    await chat.dispatch(observer, 'synthetic', id, { type: 'attach' }); assert.ok(observerFrames.some(frame => frame.event === 'attached')); assert.deepEqual(observerFrames.at(-1)!.goal_state, { active: false }); chat.notifyModelReferences([key]); assert.equal(observerFrames.at(-1)!.event, 'session_updated'); assert.equal(frames.some(frame => frame.event === 'session_updated'), false);
  } finally { release(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
