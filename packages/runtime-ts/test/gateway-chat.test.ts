import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { GatewayTemporaryChats } from '../src/gateway/temporary.ts';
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
  const chat = new GatewayChat(loop, store.state, bus, { workspaceDefaults: { defaultWorkspace: workspace, defaultRestrictToWorkspace: true } }), reads = new GatewayReads(store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true });
  const gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', chat, reads });
  try {
    const a = await connect(gateway.url), b = await connect(gateway.url), webui = await connect(gateway.url, 'synthetic', true);
    a.send({ type: 'new_chat', request_id: 'create:1' }); const attached = await a.next('attached'); assert.equal(attached.request_id, 'create:1'); const id = String(attached.chat_id); assert.deepEqual(await store.state.listSessions(), []);
    b.send({ type: 'attach', chat_id: id }); assert.equal((await b.next('attached')).chat_id, id);
    webui.send({ type: 'message', chat_id: id, content: 'forbidden' }); assert.equal((await webui.next('error')).detail, 'gateway action is not implemented');
    a.send({ type: 'message', chat_id: id, turn_id: 'turn:1', content: 'synthetic input' });
    assert.equal((await a.next('message_accepted')).turn_id, 'turn:1');
    assert.equal((await b.next('user_message')).text, 'synthetic input');
    for (const peer of [a, b]) { assert.deepEqual(await peer.next('turn_model_updated'), { event: 'turn_model_updated', model_name: 'synthetic', context_window_tokens: 10000, chat_id: id }); assert.equal((await peer.next('message')).text, 'synthetic answer'); assert.equal((await peer.next('turn_end')).outcome, 'completed'); }
    assert.equal(a.frames.filter(frame => frame.event === 'user_message').length, 0);
    assert.equal(calls, 1);
    await store.state.mutateMetadata('websocket:' + id, metadata => { metadata.workspace_scope = { project_path: builtin, access_mode: 'restricted' }; });
    b.send({ type: 'message', chat_id: id, turn_id: 'scope:foreign', content: 'must not read foreign session scope' }); assert.match(String((await b.next('error')).reason), /configured development workspace/); assert.equal(calls, 1); assert.equal((await store.state.read('websocket:' + id))?.messages.length, 2);
    await store.state.mutateMetadata('websocket:' + id, metadata => { metadata.workspace_scope = { project_path: workspace, access_mode: 'restricted' }; });
    a.socket.terminate(); const c = await connect(gateway.url); c.send({ type: 'attach', chat_id: id }); await c.next('attached');
    const headers = { Authorization: `Bearer ${webui.token.api_token}` };
    const history = await (await fetch(`${gateway.url}/api/sessions/${encodeURIComponent('websocket:' + id)}/webui-thread`, { headers })).json();
    assert.deepEqual(history.events.map((event: ConfigObject) => event.event), ['user_message', 'message', 'turn_end']); assert.equal(calls, 1);
    c.send({ type: 'message', chat_id: id, turn_id: 'turn:1', content: 'synthetic input' }); assert.match(String((await c.next('error')).detail), /already accepted/); assert.equal(calls, 1);
    b.send({ type: 'message', chat_id: id, content: '/stop' }); assert.equal((await b.next('message')).text, 'No active task.');
    const snapshot = await store.state.read('websocket:' + id); assert.equal(snapshot?.messages.length, 2);
    const temporary = new GatewayTemporaryChats(loop, store.state, workspace), temporaryOwner = {};
    const temporaryId = await temporary.create(temporaryOwner, true);
    b.send({ type: 'attach', chat_id: temporaryId }); assert.equal((await b.next('error')).detail, 'session not found');
    b.send({ type: 'message', chat_id: temporaryId, content: 'forbidden transient' }); assert.equal((await b.next('error')).detail, 'session not found'); assert.equal(calls, 1);
    await temporary.disconnect(temporaryOwner);

    // A new listener must reauthenticate and can read the same committed display data.
    const replacement = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', reads });
    try {
      assert.equal((await fetch(`${replacement.url}/api/sessions`, { headers })).status, 401);
      const fresh = await connect(replacement.url, 'synthetic', true);
      const recovered = await (await fetch(`${replacement.url}/api/sessions/${encodeURIComponent('websocket:' + id)}/webui-thread`, { headers: { Authorization: `Bearer ${fresh.token.api_token}` } })).json();
      assert.deepEqual(recovered, history); assert.equal(calls, 1); assert.notEqual(replacement.identity.gatewayId, gateway.identity.gatewayId);
    } finally { await replacement.close(); }
    const sourceBefore = await store.state.read('websocket:' + id);
    for (const index of [0, 1]) {
      c.send({ type: 'fork_chat', source_chat_id: id, before_user_index: index, request_id: `fork:${index}`, title: 'Title: "Synthetic fork!"' });
      const fork = await c.next('attached'); assert.equal(fork.request_id, `fork:${index}`);
      const forkKey = 'websocket:' + String(fork.chat_id), cloned = await store.state.read(forkKey);
      assert.equal(cloned?.messages.length, index * 2); assert.equal(cloned?.metadata.title, 'Synthetic fork');
      const projectedFork = await (await fetch(`${gateway.url}/api/sessions/${encodeURIComponent(forkKey)}/webui-thread`, { headers })).json();
      assert.equal(projectedFork.fork_boundary_event_index, index * 3); assert.equal(projectedFork.events.length, index * 3);
      const { spawn } = await import('node:child_process'); const { fileURLToPath } = await import('node:url'); const root = fileURLToPath(new URL('../../../', import.meta.url));
      const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-read-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root } });
      let output = '', errors = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; });
      child.stdin.end(JSON.stringify({ database: join(store.location.sessionsDirectory, 'sessions.sqlite3'), key: forkKey, limit: 160, include_model_requests: false }));
      const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const { workspace_scope: _scope, ...actual } = projectedFork; assert.deepEqual(actual, JSON.parse(output));
    }
    const beforeInvalid = (await store.state.listSessions()).length;
    c.send({ type: 'fork_chat', source_chat_id: id, before_user_index: 99, request_id: 'fork:invalid' }); assert.equal((await c.next('error')).request_id, 'fork:invalid');
    assert.equal((await store.state.listSessions()).length, beforeInvalid); assert.deepEqual(await store.state.read('websocket:' + id), sourceBefore);
    const stagedFrames: ConfigObject[] = [], stagingPeer = { send(frame: ConfigObject) { stagedFrames.push(frame); } }; for (let index = 0; index < 256; index++) await chat.dispatch(stagingPeer, 'bounded-stage', 'unused', { type: 'new_chat' });
    assert.equal(stagedFrames.filter(frame => frame.event === 'attached').length, 256); assert.equal(stagedFrames.filter(frame => frame.event === 'session_updated' && frame.workspace_scope).length, 256); assert.equal((await store.state.listSessions()).length, beforeInvalid); await assert.rejects(chat.dispatch(stagingPeer, 'bounded-stage', 'unused', { type: 'new_chat' }), /staged chat capacity/);
    const firstStaged = String(stagedFrames[0].chat_id); await chat.dispatch(stagingPeer, 'bounded-stage', 'unused', { type: 'attach', chat_id: firstStaged }); assert.equal(stagedFrames.at(-1)?.chat_id, firstStaged); assert.deepEqual(await chat.deleteSession('websocket:' + firstStaged), { deleted: false }); await chat.dispatch(stagingPeer, 'bounded-stage', 'unused', { type: 'new_chat' }); assert.equal((await store.state.listSessions()).length, beforeInvalid); assert.equal(calls, 1);


  } finally { await gateway.close(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('active client stop cancels once, rejects duplicate turn identity and listener shutdown drains cancellation', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-chat-stop-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin');
  await mkdir(workspace); await mkdir(builtin);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>();
  let calls = 0, started!: () => void; let reached = new Promise<void>(resolve => { started = resolve; });
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', model: { chatStream: async (_request, callbacks, signal) => { calls++; await callbacks?.onContentDelta?.('synthetic partial', signal!); started(); return new Promise<ChatResponse>((_resolve, reject) => { signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }); }); } }, maxTokens: 32, temperature: 0, contextWindowTokens: 10000 }) });
  const chat = new GatewayChat(loop, store.state, bus, { streaming: true }), gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', chat });
  let stopped = false;
  try {
    const a = await connect(gateway.url), b = await connect(gateway.url); const id = String(a.ready.chat_id);
    a.send({ type: 'new_chat', request_id: 'reject-temporary', temporary: true }); assert.equal((await a.next('error')).request_id, 'reject-temporary'); assert.equal((await store.state.listSessions()).length, 0);
    b.send({ type: 'attach', chat_id: 'missing' }); assert.equal((await b.next('error')).detail, 'session not found'); assert.equal((await store.state.listSessions()).length, 0);
    a.send({ type: 'message', content: 'blocked', turn_id: 'blocked:1' }); await a.next('message_accepted'); await reached;
    b.send({ type: 'attach', chat_id: id }); await b.next('attached');
    b.send({ type: 'fork_chat', source_chat_id: id, before_user_index: 0, request_id: 'fork:busy' }); assert.equal((await b.next('error')).request_id, 'fork:busy');
    b.send({ type: 'message', chat_id: id, content: 'duplicate execution', turn_id: 'blocked:1' }); assert.equal((await b.next('error')).detail, 'turn_id is already being admitted'); assert.equal(calls, 1);
    b.send({ type: 'message', chat_id: id, content: '/stop', turn_id: [] }); assert.equal((await b.next('error')).detail, 'invalid turn_id'); assert.equal(a.frames.some(frame => frame.event === 'turn_end'), false);
    b.send({ type: 'message', chat_id: id, content: '/stop', webui: true, locale: 'zh-CN', turn_id: 'stop:1' }); assert.equal((await b.next('message_accepted')).starts_turn, false);
    assert.equal((await a.next('stream_end')).text, 'synthetic partial');
    assert.equal((await a.next('turn_end')).outcome, 'cancelled'); assert.equal((await b.next('turn_end')).outcome, 'cancelled'); assert.equal(calls, 1);
    reached = new Promise<void>(resolve => { started = resolve; });
    a.send({ type: 'message', content: 'shutdown blocked', turn_id: 'blocked:2' }); await a.next('message_accepted'); await reached;
    await gateway.close(); stopped = true; assert.equal(calls, 2);
    const state = await store.state.read('websocket:' + id); assert.equal(state?.metadata.pending_user_turn, undefined);
  } finally { if (!stopped) await gateway.close(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('persisted streaming reasoning and answer survive disconnect and a full store reopen without another turn', { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-stream-reopen-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin');
  await mkdir(workspace); await mkdir(builtin);
  let calls = 0, release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  async function create() {
    const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>();
    const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', model: { chatStream: async (_request, callbacks, signal) => {
      calls++; await callbacks?.onThinkingDelta?.('synthetic thought', signal!); await callbacks?.onContentDelta?.('synthetic ', signal!); await held; await callbacks?.onContentDelta?.('answer', signal!); return response('synthetic answer');
    } }, maxTokens: 32, temperature: 0, contextWindowTokens: 10000 }) });
    const chat = new GatewayChat(loop, store.state, bus, { streaming: true });
    const gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', chat, reads: new GatewayReads(store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }) });
    return { store, loop, chat, gateway, async close() { await gateway.close(); await loop.close(); await store.close(); } };
  }
  let runtime = await create();
  try {
    const a = await connect(runtime.gateway.url), b = await connect(runtime.gateway.url), owner = await connect(runtime.gateway.url, 'synthetic', true);
    a.send({ type: 'new_chat', request_id: 'stream' }); const id = String((await a.next('attached')).chat_id);
    b.send({ type: 'attach', chat_id: id }); await b.next('attached');
    a.send({ type: 'message', chat_id: id, turn_id: 'stream:1', content: 'synthetic streaming input' }); await a.next('message_accepted');
    assert.equal((await b.next('reasoning_delta')).text, 'synthetic thought'); assert.equal((await b.next('reasoning_end')).text, 'synthetic thought');
    assert.equal((await b.next('delta')).text, 'synthetic '); a.socket.terminate(); release();
    assert.equal((await b.next('delta')).text, 'answer'); const ended = await b.next('stream_end'); assert.equal(ended.text, 'synthetic answer'); assert.ok(Number(ended.text_from_seq) < Number(ended.turn_seq));
    assert.equal((await b.next('turn_end')).outcome, 'completed'); assert.equal(calls, 1); assert.equal(b.frames.some(frame => frame.event === 'message'), false);
    const path = `/api/sessions/${encodeURIComponent('websocket:' + id)}/webui-thread`;
    const history = await (await fetch(runtime.gateway.url + path, { headers: { Authorization: `Bearer ${owner.token.api_token}` } })).json();
    assert.deepEqual(history.events.map((event: ConfigObject) => event.event), ['user_message', 'reasoning_end', 'stream_end', 'turn_end']);
    const telemetry = await (await fetch(runtime.gateway.url + path + '?include_model_requests=1', { headers: { Authorization: `Bearer ${owner.token.api_token}` } })).json(), requests = telemetry.events.filter((event: ConfigObject) => event.event === 'model_request');
    assert.deepEqual(requests.map((event: ConfigObject) => event.phase), ['started', 'completed']); assert.deepEqual(requests[0].response_input_ids, ['user:stream:1']); assert.equal(requests[0].request_id, requests[1].request_id); assert.equal(requests[1].request_usage.request_count, 1); assert.equal(requests[1].context_window_tokens, 10000);
    const { spawn } = await import('node:child_process'); const { fileURLToPath } = await import('node:url');
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-read-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root } });
    let output = '', errors = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; });
    child.stdin.end(JSON.stringify({ database: join(runtime.store.location.sessionsDirectory, 'sessions.sqlite3'), key: 'websocket:' + id, limit: 160, include_model_requests: false }));
    const [status] = await once(child, 'close'); assert.equal(status, 0, errors);
    const { workspace_scope: _scope, ...projected } = history; assert.deepEqual(projected, JSON.parse(output));

    const oldIdentity = runtime.gateway.identity.gatewayId, oldApi = owner.token.api_token;
    await runtime.close(); runtime = await create();
    assert.notEqual(runtime.gateway.identity.gatewayId, oldIdentity);
    assert.equal((await fetch(runtime.gateway.url + path, { headers: { Authorization: `Bearer ${oldApi}` } })).status, 401);
    const c = await connect(runtime.gateway.url), fresh = await connect(runtime.gateway.url, 'synthetic', true);
    c.send({ type: 'attach', chat_id: id }); await c.next('attached');
    const restored = await (await fetch(runtime.gateway.url + path, { headers: { Authorization: `Bearer ${fresh.token.api_token}` } })).json();
    assert.deepEqual(restored, history); assert.equal(calls, 1);
    assert.deepEqual(await (await fetch(runtime.gateway.url + path + '?include_model_requests=1', { headers: { Authorization: `Bearer ${fresh.token.api_token}` } })).json(), telemetry);
    c.send({ type: 'message', chat_id: id, turn_id: 'stream:1', content: 'synthetic streaming input' }); assert.match(String((await c.next('error')).detail), /already accepted/); assert.equal(calls, 1);
  } finally { release(); await runtime.close(); await rm(directory, { recursive: true, force: true }); }
});

test('real client tool progress omits binary presentation data while retaining the model result', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-tool-progress-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin'); await mkdir(workspace); await mkdir(builtin);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>();
  let calls = 0, executions = 0; const modelInputs: string[] = [], binary = 'data:image/png;base64,U1lOVEhFVElD';
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: {
    definitions: [{ type: 'function', function: { name: 'synthetic', description: 'Synthetic local test result', parameters: { type: 'object', properties: {} } } }], validate: () => [], execute: async () => { executions++; return { status: 'ok', content: { binary, detail: 'synthetic '.repeat(5000) } }; },
  }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', maxTokens: 32, temperature: 0, contextWindowTokens: 100000, model: { chatStream: async request => {
    modelInputs.push(JSON.stringify(request.messages)); calls++;
    return calls === 1 ? { ...response(''), finish_reason: 'tool_calls', tool_calls: [{ id: 'synthetic:1', name: 'synthetic', arguments: {}, extra_content: null, provider_specific_fields: null, function_provider_specific_fields: null }] } : response('synthetic tool answer');
  } } }) });
  const chat = new GatewayChat(loop, store.state, bus, { streaming: true }), gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', chat, reads: new GatewayReads(store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }) });
  let stopped = false;
  try {
    const client = await connect(gateway.url), owner = await connect(gateway.url, 'synthetic', true);
    client.send({ type: 'message', content: 'synthetic tool input' }); await client.next('message_accepted');
    const running = await client.next('message'), completed = await client.next('message');
    assert.equal(running.kind, 'tool_hint'); assert.equal((running.tool_events as ConfigObject[])[0].phase, 'start'); assert.equal((running.tool_events as ConfigObject[])[0].call_id, 'synthetic:1');
    const finished = (completed.tool_events as ConfigObject[])[0]; assert.equal(finished.phase, 'end'); assert.equal((finished.result as ConfigObject).binary, '[binary content omitted from WebUI]');
    assert.equal((await client.next('stream_end')).text, 'synthetic tool answer'); assert.equal((await client.next('turn_end')).outcome, 'completed');
    assert.equal(executions, 1); assert.equal(calls, 2); assert.match(modelInputs[1], /data:image\/png;base64,U1lOVEhFVElD/);
    const key = 'websocket:' + client.ready.chat_id, path = `${gateway.url}/api/sessions/${encodeURIComponent(key)}/webui-thread`, headers = { Authorization: `Bearer ${owner.token.api_token}` };
    const thread = await fetch(path, { headers }); assert.equal(thread.status, 200); const history = await thread.json();
    const activity = history.events.find((event: ConfigObject) => event.trace_detail); assert.ok(activity); assert.equal(activity.tool_events, undefined); assert.deepEqual(activity.projection_receipts, [{ turn_id: history.completed_turn_ids[0], ranges: [[4, 5]] }]);
    const ref = activity.trace_detail.ref;
    const detail = await (await fetch(path + '/trace-detail?ref=' + encodeURIComponent(ref), { headers })).json(); assert.equal(detail.events.length, 2);
    const { spawn } = await import('node:child_process'); const { fileURLToPath } = await import('node:url'); const root = fileURLToPath(new URL('../../../', import.meta.url));
    async function expected(trace_ref?: string) {
      const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-read-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root } });
      let output = '', errors = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; }); child.stdin.end(JSON.stringify({ database: join(store.location.sessionsDirectory, 'sessions.sqlite3'), key, include_model_requests: false, ...(trace_ref ? { trace_ref } : {}) }));
      const [status] = await once(child, 'close'); assert.equal(status, 0, errors); return JSON.parse(output);
    }
    const { workspace_scope: _scope, ...projected } = history; assert.deepEqual(projected, await expected()); assert.deepEqual(detail, await expected(ref));
    assert.equal((await fetch(path + '/trace-detail', { headers })).status, 400); assert.equal((await fetch(path + '/trace-detail?ref=bad', { headers })).status, 404);
    assert.equal((await fetch(path + '/trace-detail?ref=' + encodeURIComponent(ref))).status, 401);
    const reconnect = await connect(gateway.url); reconnect.send({ type: 'attach', chat_id: String(client.ready.chat_id) }); await reconnect.next('attached'); assert.deepEqual(await (await fetch(path, { headers })).json(), history); assert.equal(calls, 2);
    await gateway.close(); await loop.close(); await store.close(); stopped = true;
    const reopened = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') });
    const restarted = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', reads: new GatewayReads(reopened.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }) });
    try {
      const freshOwner = await connect(restarted.url, 'synthetic', true), freshHeaders = { Authorization: `Bearer ${freshOwner.token.api_token}` }, freshPath = `${restarted.url}/api/sessions/${encodeURIComponent(key)}/webui-thread`;
      assert.deepEqual(await (await fetch(freshPath, { headers: freshHeaders })).json(), history);
      assert.deepEqual(await (await fetch(freshPath + '/trace-detail?ref=' + encodeURIComponent(ref), { headers: freshHeaders })).json(), detail); assert.equal(calls, 2);
    } finally { await restarted.close(); await reopened.close(); }


  } finally { if (!stopped) { await gateway.close(); await loop.close(); await store.close(); } await rm(directory, { recursive: true, force: true }); }
});
