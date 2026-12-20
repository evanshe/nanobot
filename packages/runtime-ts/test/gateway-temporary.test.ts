import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentLoop, ContextBuilder, GatewayChat, MessageBus, WorkspaceScopeResolver, currentWorkspaceScope, openSessionStore } from '@nanobot/runtime';
import type { AgentRuntime, ChatRequest, ChatResponse, ConfigObject } from '@nanobot/runtime';
import { GatewayTemporaryChats } from '../src/gateway/temporary.ts';
test('internal WebUI temporary owner isolates memory, restricts scope, disables background tools and cancels disposal', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-temporary-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin');
  await mkdir(workspace); await mkdir(builtin); await mkdir(join(workspace, 'memory'));
  for (const path of ['SOUL.md', 'USER.md', 'memory/MEMORY.md']) await writeFile(join(workspace, path), 'SYNTHETIC_PRIVATE_MEMORY');
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>(), requests: ChatRequest[] = [];
  let block = false, fail = false, reached!: () => void; let started = new Promise<void>(resolve => { reached = resolve; });
  const definitions = ['echo', 'create_goal', 'update_goal', 'subagent', 'cron'].map(name => ({ type: 'function', function: { name, description: 'Synthetic local test tool', parameters: { type: 'object', properties: {} } } }));
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), workspaceScopes: new WorkspaceScopeResolver({ defaultWorkspace: workspace, defaultRestrictToWorkspace: false }), tools: { definitions, validate: () => [], execute: async () => { throw new Error('test never executes tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', maxTokens: 32, temperature: 0, contextWindowTokens: 10000, model: { chatStream: async (request, _callbacks, signal) => {
    assert.equal(currentWorkspaceScope()?.accessMode, 'restricted'); assert.equal(currentWorkspaceScope()?.projectPath, workspace);
    requests.push(structuredClone(request));
    if (block) { reached(); return new Promise<ChatResponse>((_resolve, reject) => { signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }); }); }
    return { content: fail ? 'synthetic model failure' : 'synthetic temporary answer', reasoning_content: null, finish_reason: fail ? 'error' : 'stop', tool_calls: [], usage: null };
  } } }) });
  const sharedChat = new GatewayChat(loop, store.state, bus), temporary = new GatewayTemporaryChats(loop, store.state, workspace, bus), owner = {}, other = {};
  try {
    await assert.rejects(temporary.create(other, false), /access_denied/);
    const chat = await temporary.create(owner, true); assert.equal(temporary.isTemporary(chat), true);
    assert.throws(() => temporary.message(other, chat, 'forbidden'), /unavailable/); assert.throws(() => temporary.validateAttach(chat), /unavailable/);
    assert.throws(() => temporary.message(owner, chat, '/restart'), /command_rejected/);
    assert.equal((await temporary.message(owner, chat, 'first temporary input'))?.content, 'synthetic temporary answer');
    await temporary.message(owner, chat, 'second temporary input');
    assert.doesNotMatch(JSON.stringify(requests), /SYNTHETIC_PRIVATE_MEMORY/);
    assert.match(JSON.stringify(requests[1].messages), /first temporary input/);
    assert.deepEqual(requests[0].tools?.map(tool => (tool.function as { name: string }).name), ['echo']);
    const rows = await store.state.snapshot(snapshot => snapshot.all('SELECT key FROM sessions')); assert.deepEqual(rows, []);
    const transient = await store.state.read(`websocket:${chat}`); assert.equal(transient?.policy.persist, false); assert.equal(transient?.policy.logContent, false);
    block = true; const pending = temporary.message(owner, chat, 'blocked temporary'); await started;
    await temporary.disconnect(owner); await assert.rejects(pending, error => error instanceof Error && error.name === 'AbortError');
    assert.equal(await store.state.read(`websocket:${chat}`), null); assert.throws(() => temporary.message(owner, chat, 'late input'), /unavailable/); assert.throws(() => temporary.validateAttach(chat), /unavailable/);
    assert.deepEqual(await store.state.snapshot(snapshot => snapshot.all('SELECT key FROM sessions')), []);
    block = false; const frames: ConfigObject[] = [], peer = { send(frame: ConfigObject) { frames.push(frame); } }, deniedFrames: ConfigObject[] = [], denied = { send(frame: ConfigObject) { deniedFrames.push(frame); } };
    await temporary.dispatch(denied, false, { type: 'new_temporary_chat', request_id: 'denied:create' }); assert.equal(deniedFrames[0].request_id, 'denied:create'); assert.equal(deniedFrames[0].detail, 'access_denied');
    await temporary.dispatch(peer, true, { type: 'new_temporary_chat', request_id: 'temporary:create' }); const temporaryId = String(frames[0].chat_id); assert.equal(frames[0].request_id, 'temporary:create'); assert.equal(frames[0].temporary, true);
    await temporary.dispatch(denied, true, { type: 'message', chat_id: temporaryId, content: 'forbidden' }); assert.equal(deniedFrames.at(-1)?.detail, 'temporary_chat_unavailable');
    await temporary.dispatch(peer, true, { type: 'attach', chat_id: temporaryId }); assert.equal(frames.at(-1)?.detail, 'temporary_chat_unavailable');
    let begin = frames.length; await temporary.dispatch(peer, true, { type: 'message', chat_id: temporaryId, content: 'protocol synthetic input', turn_id: 'temporary:1', webui: true });
    assert.deepEqual(frames.slice(begin).map(frame => frame.event), ['message_accepted', 'turn_model_updated', 'goal_status', 'model_request', 'retry_status', 'model_request', 'stream_end', 'goal_status', 'turn_end']); assert.equal(frames.at(-1)?.outcome, 'completed'); assert.deepEqual(frames[begin + 1], { event: 'turn_model_updated', model_name: 'synthetic', context_window_tokens: 10000, chat_id: temporaryId });
    const count = requests.length; await temporary.dispatch(peer, true, { type: 'message', chat_id: temporaryId, content: 'protocol synthetic input', turn_id: 'temporary:1' }); assert.equal(frames.at(-1)?.detail, 'turn_id was already accepted'); assert.equal(requests.length, count);
    fail = true; await temporary.dispatch(peer, true, { type: 'message', chat_id: temporaryId, content: 'failed synthetic input', turn_id: 'temporary:error' }); assert.equal(frames.at(-1)?.outcome, 'failed'); fail = false;
    block = true; started = new Promise<void>(resolve => { reached = resolve; }); const stopped = temporary.dispatch(peer, true, { type: 'message', chat_id: temporaryId, content: 'blocked protocol input', turn_id: 'temporary:stop' }); await started;
    await temporary.dispatch(peer, true, { type: 'message', chat_id: temporaryId, content: '/stop', turn_id: 'stop:control' }); await stopped; assert.equal(frames.find(frame => frame.event === 'turn_end' && frame.turn_id === 'temporary:stop')?.outcome, 'cancelled');
    started = new Promise<void>(resolve => { reached = resolve; }); const discarded = temporary.dispatch(peer, true, { type: 'message', chat_id: temporaryId, content: 'discarded protocol input', turn_id: 'temporary:discard' }); await started; begin = frames.length;
    await temporary.dispatch(peer, true, { type: 'discard_temporary_chat', chat_id: temporaryId }); await discarded; assert.deepEqual(frames.slice(begin), []); assert.equal(await store.state.read(`websocket:${temporaryId}`), null);
    const lateFrames: ConfigObject[] = [], late = { send(frame: ConfigObject) { lateFrames.push(frame); } }, creation = temporary.dispatch(late, true, { type: 'new_temporary_chat', request_id: 'late:create' }); await temporary.disconnect(late); await creation; assert.deepEqual(lateFrames, []);
    assert.deepEqual(await store.state.snapshot(snapshot => snapshot.all('SELECT key FROM sessions')), []);

  } finally { await temporary.close(); await sharedChat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('temporary model preparation and reference hydration are revoked before commit by stop, disposal, disconnect and close', { timeout: 10000 }, async () => {
  for (const phase of ['model', 'references']) for (const cancellation of ['stop', 'discard', 'disconnect', 'close']) {
    const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-temporary-model-')), workspace = join(directory, 'workspace'); await mkdir(workspace);
    const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>(); let calls = 0, entered!: () => void, release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
    const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => { calls++; throw new Error('commands never resolve an agent runtime'); } });
    const temporary = new GatewayTemporaryChats(loop, store.state, workspace, bus, { sessionAccess: { async normalizeMentions() { if (phase === 'references') { entered(); await blocked; } return []; } }, modelCommands: { async prepare() { if (phase === 'model') { entered(); await blocked; } return { event: { kind: 'command_result', command: '/model', parts: [], switchedPreset: 'Selected' }, text: 'synthetic selection', selection: { basePreset: 'Selected', reasoningEffort: null, codexFastMode: null } }; } } }), frames: ConfigObject[] = [], peer = { send(frame: ConfigObject) { frames.push(frame); } };
    try {
      const chat = await temporary.create(peer, true), pending = temporary.dispatch(peer, true, { type: 'message', chat_id: chat, content: phase === 'model' ? '/model Selected' : 'synthetic reference input', ...(phase === 'references' ? { session_mentions: [{ name: 'source', session_key: 'websocket:synthetic-source' }] } : {}), turn_id: 'model:cancel', webui: true }); await reached;
      const stopped = cancellation === 'stop' ? temporary.dispatch(peer, true, { type: 'message', chat_id: chat, content: '/stop', turn_id: 'model:stop', webui: true }) : cancellation === 'discard' ? temporary.discard(peer, chat) : cancellation === 'disconnect' ? temporary.disconnect(peer) : temporary.close(); release(); await Promise.all([pending, stopped]);
      assert.equal(frames.some(frame => frame.event === 'message' || frame.event === 'turn_end' || frame.event === 'message_accepted' && frame.turn_id === 'model:cancel'), false); assert.equal(calls, 0);
      const session = await store.state.read('websocket:' + chat); if (cancellation === 'stop') { assert.equal(session?.metadata._nanobot_session_preset, undefined); assert.deepEqual(session?.messages, []); } else assert.equal(session, null);
      assert.deepEqual(await store.state.snapshot(snapshot => snapshot.all('SELECT key FROM sessions')), []); assert.deepEqual(await store.state.snapshot(snapshot => snapshot.all('SELECT session_key FROM history_entries')), []);
    } finally { release(); await temporary.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
  }
});
