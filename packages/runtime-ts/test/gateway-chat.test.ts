import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { AgentLoop, ContextBuilder, MessageBus, GatewayChat, GatewayReads, openSessionStore, startGatewayHttp } from '@nanobot/runtime';
import type { AgentRuntime, ChatResponse, ConfigObject } from '@nanobot/runtime';
const response = (content: string): ChatResponse => ({ content, finish_reason: 'stop', reasoning_content: null, tool_calls: [], usage: null });
async function connect(url: string, secret = 'synthetic', webui = false) {
  const token = await (await fetch(url + (webui ? '/webui/bootstrap' : '/auth/token'), { headers: { Authorization: `Bearer ${secret}` } })).json();
  const socket = new WebSocket(`${url.replace('http:', 'ws:')}/ws?token=${token.token}`);
  const frames: ConfigObject[] = []; let wake: (() => void) | undefined;
  socket.on('message', data => { frames.push(JSON.parse(data.toString())); wake?.(); });
  async function next(event: string): Promise<ConfigObject> {
    const deadline = Date.now() + 3000;
    while (true) {
      const index = frames.findIndex(frame => frame.event === event); if (index >= 0) return frames.splice(index, 1)[0];
      const remaining = deadline - Date.now(); if (remaining <= 0) throw new Error(`missing ${event}: ${JSON.stringify(frames)}`);
      await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => { wake = undefined; reject(new Error(`missing ${event}: ${JSON.stringify(frames)}`)); }, remaining); wake = () => { clearTimeout(timer); wake = undefined; resolve(); }; });
    }
  }
  const ready = await next('ready');
  return { socket, frames, ready, token, next, send(value: ConfigObject) { socket.send(JSON.stringify(value)); } };
}
test('two real subscribers run one durable turn and reconnect/restart read committed display history without execution', { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-chat-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin');
  await mkdir(workspace); await mkdir(builtin);
  let calls = 0;
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>();
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', model: { chatStream: async () => { calls++; return response('synthetic answer'); } }, maxTokens: 32, temperature: 0, contextWindowTokens: 10000 }) });
  const chat = new GatewayChat(loop, store.state, bus), reads = new GatewayReads(store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true });
  const gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', chat, reads });
  try {
    const a = await connect(gateway.url), b = await connect(gateway.url), webui = await connect(gateway.url, 'synthetic', true);
    a.send({ type: 'new_chat', request_id: 'create:1' }); const attached = await a.next('attached'); assert.equal(attached.request_id, 'create:1'); const id = String(attached.chat_id);
    b.send({ type: 'attach', chat_id: id }); assert.equal((await b.next('attached')).chat_id, id);
    webui.send({ type: 'message', chat_id: id, content: 'forbidden' }); assert.equal((await webui.next('error')).detail, 'gateway action is not implemented');
    a.send({ type: 'message', chat_id: id, turn_id: 'turn:1', content: 'synthetic input' });
    assert.equal((await a.next('message_accepted')).turn_id, 'turn:1');
    for (const peer of [a, b]) { assert.equal((await peer.next('user_message')).text, 'synthetic input'); assert.equal((await peer.next('message')).text, 'synthetic answer'); assert.equal((await peer.next('turn_end')).outcome, 'completed'); }
    assert.equal(calls, 1);
    a.socket.terminate(); const c = await connect(gateway.url); c.send({ type: 'attach', chat_id: id }); await c.next('attached');
    const headers = { Authorization: `Bearer ${webui.token.api_token}` };
    const history = await (await fetch(`${gateway.url}/api/sessions/${encodeURIComponent('websocket:' + id)}/webui-thread`, { headers })).json();
    assert.deepEqual(history.events.map((event: ConfigObject) => event.event), ['user_message', 'message', 'turn_end']); assert.equal(calls, 1);
    c.send({ type: 'message', chat_id: id, turn_id: 'turn:1', content: 'synthetic input' }); assert.match(String((await c.next('error')).detail), /already accepted/); assert.equal(calls, 1);
    b.send({ type: 'message', chat_id: id, content: '/stop' }); assert.equal((await b.next('message')).text, 'No active task.');
    const snapshot = await store.state.read('websocket:' + id); assert.equal(snapshot?.messages.length, 2);
    // A new listener must reauthenticate and can read the same committed display data.
    const replacement = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', reads });
    try {
      assert.equal((await fetch(`${replacement.url}/api/sessions`, { headers })).status, 401);
      const fresh = await connect(replacement.url, 'synthetic', true);
      const recovered = await (await fetch(`${replacement.url}/api/sessions/${encodeURIComponent('websocket:' + id)}/webui-thread`, { headers: { Authorization: `Bearer ${fresh.token.api_token}` } })).json();
      assert.deepEqual(recovered, history); assert.equal(calls, 1); assert.notEqual(replacement.identity.gatewayId, gateway.identity.gatewayId);
    } finally { await replacement.close(); }
  } finally { await gateway.close(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('active client stop cancels once, rejects concurrent execution and listener shutdown drains cancellation', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-chat-stop-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin');
  await mkdir(workspace); await mkdir(builtin);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>();
  let calls = 0, started!: () => void; let reached = new Promise<void>(resolve => { started = resolve; });
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', model: { chatStream: async (_request, _callbacks, signal) => { calls++; started(); return new Promise<ChatResponse>((_resolve, reject) => { signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }); }); } }, maxTokens: 32, temperature: 0, contextWindowTokens: 10000 }) });
  const chat = new GatewayChat(loop, store.state, bus), gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', chat });
  let stopped = false;
  try {
    const a = await connect(gateway.url), b = await connect(gateway.url); const id = String(a.ready.chat_id);
    a.send({ type: 'new_chat', request_id: 'reject-temporary', temporary: true }); assert.equal((await a.next('error')).request_id, 'reject-temporary'); assert.equal((await store.state.listSessions()).length, 0);
    b.send({ type: 'attach', chat_id: 'missing' }); assert.equal((await b.next('error')).detail, 'session not found'); assert.equal((await store.state.listSessions()).length, 0);
    a.send({ type: 'message', content: 'blocked', turn_id: 'blocked:1' }); await a.next('message_accepted'); await reached;
    b.send({ type: 'attach', chat_id: id }); await b.next('attached');
    b.send({ type: 'message', chat_id: id, content: 'duplicate execution' }); assert.equal((await b.next('error')).detail, 'chat already has an active turn'); assert.equal(calls, 1);
    b.send({ type: 'message', chat_id: id, content: '/stop' }); await b.next('message');
    assert.equal((await a.next('turn_end')).outcome, 'cancelled'); assert.equal((await b.next('turn_end')).outcome, 'cancelled'); assert.equal(calls, 1);
    reached = new Promise<void>(resolve => { started = resolve; });
    a.send({ type: 'message', content: 'shutdown blocked', turn_id: 'blocked:2' }); await a.next('message_accepted'); await reached;
    await gateway.close(); stopped = true; assert.equal(calls, 2);
    const state = await store.state.read('websocket:' + id); assert.equal(state?.metadata.pending_user_turn, undefined);
  } finally { if (!stopped) await gateway.close(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
