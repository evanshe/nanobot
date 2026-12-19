import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentLoop, ContextBuilder, MessageBus, openSessionStore } from '@nanobot/runtime';
import type { AgentRuntime, ChatResponse, ConfigObject } from '@nanobot/runtime';
import { GatewayTemporaryChats } from '../src/gateway/temporary.ts';
const response = (text: string): ChatResponse => ({ content: text, reasoning_content: null, finish_reason: 'stop', tool_calls: [], usage: null });
test('temporary stream delivers live reasoning, model requests and tool display only to its owner without persistent facts', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-temporary-stream-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin'); await mkdir(workspace); await mkdir(builtin);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>(), requests: string[] = []; let calls = 0, executions = 0, release!: () => void, reached!: () => void, blocked!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), live = new Promise<void>(resolve => { reached = resolve; }), stopping = new Promise<void>(resolve => { blocked = resolve; }), binary = 'data:image/png;base64,U1lOVEhFVElD';
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [{ type: 'function', function: { name: 'synthetic', description: 'Synthetic local test result', parameters: { type: 'object', properties: {} } } }], validate: () => [], execute: async () => { executions++; return { status: 'ok', content: { binary, text: 'synthetic temporary tool result' } }; } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', maxTokens: 32, temperature: 0, contextWindowTokens: 100000, model: { chatStream: async (request, callbacks, signal) => {
    requests.push(JSON.stringify(request.messages)); calls++;
    if (calls === 1) { await callbacks?.onThinkingDelta?.('synthetic temporary reasoning', signal!); await callbacks?.onContentDelta?.('synthetic temporary preface', signal!); return { ...response('synthetic temporary preface'), finish_reason: 'tool_calls', tool_calls: [{ id: 'temporary:tool', name: 'synthetic', arguments: {}, extra_content: null, provider_specific_fields: null, function_provider_specific_fields: null }] }; }
    if (calls === 2) { await callbacks?.onContentDelta?.('synthetic temporary partial', signal!); reached(); await gate; await callbacks?.onContentDelta?.(' tail', signal!); return response('synthetic temporary partial tail'); }
    await callbacks?.onContentDelta?.('synthetic stopped partial', signal!); blocked(); return new Promise<ChatResponse>((_resolve, reject) => { signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }); });
  } } }) }), temporary = new GatewayTemporaryChats(loop, store.state, workspace, bus), frames: ConfigObject[] = [], peer = { send(frame: ConfigObject) { frames.push(frame); } }, otherFrames: ConfigObject[] = [], other = { send(frame: ConfigObject) { otherFrames.push(frame); } };
  try {
    await temporary.dispatch(peer, true, { type: 'new_temporary_chat' }); const id = String(frames[0].chat_id);
    const pending = temporary.dispatch(peer, true, { type: 'message', chat_id: id, content: 'synthetic temporary input', turn_id: 'stream:1', locale: 'zh-CN', workspace_scope: { project_path: workspace, access_mode: 'restricted' } }); await live;
    assert.equal(frames.some(frame => frame.event === 'delta' && frame.text === 'synthetic temporary partial'), true); assert.equal(frames.some(frame => frame.event === 'turn_end'), false);
    await bus.publishOutbound({ channel: 'websocket', chatId: id, metadata: { webui_turn_id: 'foreign' }, content: 'must-not-broadcast', event: { kind: 'stream_delta', content: 'must-not-broadcast' } });
    await temporary.dispatch(other, true, { type: 'message', chat_id: id, content: 'forbidden other owner' }); assert.equal(otherFrames[0].detail, 'temporary_chat_unavailable'); assert.equal(calls, 2); release(); await pending;
    assert.equal(executions, 1); assert.match(requests[1], /data:image\/png;base64/); assert.doesNotMatch(JSON.stringify(frames), /data:image\/png;base64|must-not-broadcast/);
    assert.equal(frames.filter(frame => frame.event === 'reasoning_delta').map(frame => frame.text).join(''), 'synthetic temporary reasoning'); assert.equal(frames.filter(frame => frame.event === 'reasoning_end').length, 1);
    assert.deepEqual(frames.filter(frame => frame.event === 'stream_end').map(frame => frame.text), ['synthetic temporary partial tail']); assert.equal(frames.filter(frame => frame.event === 'model_request').length, 4); assert.equal(frames.filter(frame => frame.event === 'message' && frame.tool_events).length, 2); assert.equal(frames.filter(frame => frame.event === 'turn_end').at(-1)?.outcome, 'completed'); assert.equal(frames.some(frame => frame.event === 'user_message'), false);
    const sequences = frames.filter(frame => typeof frame.turn_seq === 'number').map(frame => Number(frame.turn_seq)); assert.ok(sequences.every((value, index) => !index || value > sequences[index - 1]));
    const stopped = temporary.dispatch(peer, true, { type: 'message', chat_id: id, content: 'synthetic stop input', turn_id: 'stream:stop' }); await stopping; await temporary.dispatch(peer, true, { type: 'message', chat_id: id, content: '/stop', turn_id: 'stop:control' }); await stopped; assert.equal(frames.find(frame => frame.event === 'stream_end' && frame.turn_id === 'stream:stop')?.text, 'synthetic stopped partial'); assert.equal(frames.find(frame => frame.event === 'turn_end' && frame.turn_id === 'stream:stop')?.outcome, 'cancelled');
    assert.deepEqual(await store.state.snapshot(snapshot => snapshot.all('SELECT key FROM sessions')), []); assert.deepEqual(await store.state.snapshot(snapshot => snapshot.all('SELECT session_key FROM history_entries')), []);
    await temporary.dispatch(peer, true, { type: 'discard_temporary_chat', chat_id: id }); assert.equal(await store.state.read(`websocket:${id}`), null); assert.equal(calls, 3);
  } finally { release(); await temporary.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
