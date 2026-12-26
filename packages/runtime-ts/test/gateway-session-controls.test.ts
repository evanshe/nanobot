import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AgentLoop, ContextBuilder, MessageBus, GatewayChat, GatewayReads, openSessionStore, startGatewayHttp } from '@nanobot/runtime';
import type { AgentRuntime, ConfigObject } from '@nanobot/runtime';
import { WebSocket } from 'ws';
import { once } from 'node:events';
test('canonical-only session fork uses visible user indices and atomic display fallback, including an empty fork boundary', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-session-controls-')), workspace = join(directory, 'workspace'); await mkdir(workspace);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'state') }), bus = new MessageBus<AgentRuntime>(), defaults = { defaultWorkspace: workspace, defaultRestrictToWorkspace: true };
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace), dataDirectory: join(directory, 'data'), runtimeForSession: async () => { throw new Error('control reads cannot execute'); }, tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } } }), chat = new GatewayChat(loop, store.state, bus, { workspaceDefaults: defaults }), reads = new GatewayReads(store.state, defaults), gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', reads, chat });
  const root = fileURLToPath(new URL('../../../', import.meta.url)), key = 'websocket:canonicalonly'; let socket: WebSocket | undefined;
  try {
    const source = await store.state.get(key); source.messages.push({ role: 'system', content: 'system' }, { role: 'user', content: 'hidden user', _hidden_history: true }, { role: 'assistant', content: 'hidden answer', _hidden_history: true }, { role: 'user', content: 'first\n\nPRIVATE_RUNTIME', _runtime_context: { version: 1, suffix: 'PRIVATE_RUNTIME' }, input_id: 'user:first', webui_turn_id: 'turn:first' }, { role: 'assistant', content: 'first answer' }, { role: 'user', content: 'second', input_id: 'user:second' }, { role: 'assistant', content: 'second answer' }); await store.state.prepareInput(source);
    const original = await store.state.read(key), bootstrap = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(), headers = { Authorization: 'Bearer ' + bootstrap.api_token };
    assert.equal((await fetch(gateway.url + '/api/sessions/' + encodeURIComponent(key) + '/webui-thread', { headers })).status, 404);
    const terminal = await (await fetch(gateway.url + '/auth/token', { headers: { Authorization: 'Bearer synthetic' } })).json(); socket = new WebSocket(gateway.url.replace('http:', 'ws:') + '/ws?token=' + terminal.token); const frames: ConfigObject[] = []; socket.on('message', bytes => frames.push(JSON.parse(bytes.toString()))); await once(socket, 'open');
    const until = async (predicate: () => boolean) => { const deadline = Date.now() + 4000; while (!predicate()) { if (Date.now() > deadline) throw new Error('session control timeout: ' + JSON.stringify(frames)); await new Promise(resolve => setTimeout(resolve, 5)); } };
    await until(() => frames.some(frame => frame.event === 'ready'));
    for (const index of [0, 1, 2]) {
      socket.send(JSON.stringify({ type: 'fork_chat', source_chat_id: 'canonicalonly', before_user_index: index, request_id: 'fork:' + index })); await until(() => frames.some(frame => frame.request_id === 'fork:' + index));
      const attached = frames.find(frame => frame.request_id === 'fork:' + index)!; assert.equal(attached.event, 'attached'); const forkKey = 'websocket:' + attached.chat_id, fork = (await store.state.read(forkKey))!;
      assert.equal(fork.messages.filter(message => message.role === 'user' && message._hidden_history !== true).length, index);
      const response = await fetch(gateway.url + '/api/sessions/' + encodeURIComponent(forkKey) + '/webui-thread', { headers }); assert.equal(response.status, 200); const body = await response.json(); assert.equal(body.fork_boundary_event_index, index * 2); assert.equal(body.events.length, index * 2); assert.doesNotMatch(JSON.stringify(body), /PRIVATE_RUNTIME|hidden user|hidden answer/);
      const reference = spawnSync(join(root, '.venv/bin/python'), ['-c', 'import json,sys; from nanobot.session.manager import Session; from nanobot.webui.transcript import session_display_facts; v=json.load(sys.stdin); s=Session(v["key"]); s.messages=v["messages"]; print(json.dumps([json.loads(f.encode()) for f in session_display_facts(s)]))'], { cwd: root, env: { ...process.env, PYTHONPATH: root }, encoding: 'utf8', input: JSON.stringify({ key: forkKey, messages: fork.messages }) }); assert.equal(reference.status, 0, reference.stderr);
      const actual = await store.state.projectHistory(forkKey, async reader => (await reader.allFacts()).filter(fact => fact.kind !== 'fork_boundary').map(fact => JSON.parse(fact.encode()))); assert.deepEqual(actual, JSON.parse(reference.stdout));
      socket.send(JSON.stringify({ type: 'attach', chat_id: attached.chat_id })); await until(() => frames.filter(frame => frame.event === 'attached' && frame.chat_id === attached.chat_id).length === 2);
    }
    const count = (await store.state.listSessions()).length; socket.send(JSON.stringify({ type: 'fork_chat', source_chat_id: 'canonicalonly', before_user_index: 3, request_id: 'fork:invalid' })); await until(() => frames.some(frame => frame.request_id === 'fork:invalid')); assert.equal(frames.find(frame => frame.request_id === 'fork:invalid')!.event, 'error'); assert.equal((await store.state.listSessions()).length, count); assert.deepEqual(await store.state.read(key), original);
  } finally { socket?.terminate(); await gateway.close(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
test('a generation-bound active turn with no display facts returns an empty running thread and idle history stays absent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-empty-running-')), workspace = join(directory, 'workspace'); await mkdir(workspace);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'state') }), key = 'websocket:empty', session = await store.state.getWithInitialMetadata(key, {}), root = fileURLToPath(new URL('../../../', import.meta.url)); let generation = session.generation;
  const reads = new GatewayReads(store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }, undefined, (_key, expected) => generation === expected ? { generation, turn: 'turn:empty', startedAt: 1000 } : null);
  try {
    const actual = await reads.thread(key, new URLSearchParams()); delete actual.workspace_scope;
    const child = spawnSync(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-read-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root }, encoding: 'utf8', input: JSON.stringify({ database: join(store.location.sessionsDirectory, 'sessions.sqlite3'), key, active_turn_id: 'turn:empty', active_turn_started_at: 1 }) }); assert.equal(child.status, 0, child.stderr); assert.deepEqual(actual, JSON.parse(child.stdout)); generation = 'retired'; await assert.rejects(reads.thread(key, new URLSearchParams()), /webui thread not found/);
    assert.deepEqual(await store.state.projectHistory(key, reader => reader.allFacts()), []);
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});
