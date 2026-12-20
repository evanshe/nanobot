import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentLoop, ContextBuilder, GatewayChat, MessageBus, openSessionStore } from '@nanobot/runtime';
import type { AgentRuntime, ChatRequest, ConfigObject } from '@nanobot/runtime';
const until = async (check: () => boolean) => { const deadline = Date.now() + 5000; while (!check()) { if (Date.now() > deadline) throw new Error('late followup condition timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
test('input arriving after terminal injection snapshot waits for the preceding display before starting its physical turn', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-followup-late-')), workspace = join(directory, 'workspace'); await mkdir(workspace);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>(), requests: ChatRequest[] = [], frames: ConfigObject[] = [], peer = { send(frame: ConfigObject) { frames.push(frame); } };
  let entered!: () => void, release!: () => void; const reached = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; }), original = store.state.finishTurn.bind(store.state); let first = true;
  store.state.finishTurn = async draft => { if (first) { first = false; entered(); await held; } await original(draft); };
  const defaults = { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }, loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', model: { chatStream: async request => { requests.push(structuredClone(request)); return { content: 'synthetic late answer ' + requests.length, finish_reason: 'stop', reasoning_content: null, tool_calls: [], usage: null }; } }, maxTokens: 32, temperature: 0, contextWindowTokens: 20000 }) }), chat = new GatewayChat(loop, store.state, bus, { streaming: true, workspaceDefaults: defaults });
  try {
    const primary = chat.dispatch(peer, 'synthetic', 'late-followup', { type: 'message', chat_id: 'late-followup', content: 'synthetic first late prompt', turn_id: 'late:first' }); await reached;
    const followup = chat.dispatch(peer, 'synthetic', 'late-followup', { type: 'message', chat_id: 'late-followup', content: 'synthetic second late prompt', turn_id: 'late:second' }); await until(() => frames.some(frame => frame.event === 'message_accepted' && frame.turn_id === 'late:second')); assert.equal(requests.length, 1); release(); await Promise.all([primary, followup]);
    assert.equal(requests.length, 2); assert.match(JSON.stringify(requests[1].messages), /synthetic first late prompt/); assert.match(JSON.stringify(requests[1].messages), /synthetic late answer 1/); assert.match(JSON.stringify(requests[1].messages), /synthetic second late prompt/);
    assert.deepEqual(frames.filter(frame => frame.event === 'turn_end').map(frame => frame.turn_id), ['late:first', 'late:second']); assert.deepEqual(frames.filter(frame => frame.event === 'stream_end').map(frame => [frame.turn_id, frame.response_input_ids]), [['late:first', ['user:late:first']], ['late:second', ['user:late:second']]]);
    assert.ok(frames.findIndex(frame => frame.event === 'turn_end' && frame.turn_id === 'late:first') < frames.findIndex(frame => frame.event === 'model_request' && frame.turn_id === 'late:second')); assert.equal((await store.state.read('websocket:late-followup'))!.metadata.pending_user_followups, undefined);
  } finally { release(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('nonstreaming ordinary injection attributes its final answer to the latest accepted input', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-followup-nonstream-')), workspace = join(directory, 'workspace'); await mkdir(workspace);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>(), frames: ConfigObject[] = [], peer = { send(frame: ConfigObject) { frames.push(frame); } };
  let entered!: () => void, release!: () => void, calls = 0; const reached = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', model: { chatStream: async () => { calls++; if (calls === 1) { entered(); await held; } return { content: 'synthetic nonstream answer ' + calls, finish_reason: 'stop', reasoning_content: null, tool_calls: [], usage: null }; } }, maxTokens: 32, temperature: 0, contextWindowTokens: 20000 }) }), chat = new GatewayChat(loop, store.state, bus, { workspaceDefaults: { defaultWorkspace: workspace, defaultRestrictToWorkspace: true } });
  try {
    const primary = chat.dispatch(peer, 'synthetic', 'nonstream-followup', { type: 'message', content: 'synthetic first nonstream prompt', turn_id: 'nonstream:first' }); await reached;
    const followup = chat.dispatch(peer, 'synthetic', 'nonstream-followup', { type: 'message', content: 'synthetic second nonstream prompt', turn_id: 'nonstream:second' }); await until(() => frames.some(frame => frame.event === 'message_accepted' && frame.turn_id === 'nonstream:second')); release(); await Promise.all([primary, followup]);
    assert.equal(calls, 2); assert.deepEqual(frames.filter(frame => frame.event === 'message').map(frame => [frame.text, frame.response_input_ids]), [['synthetic nonstream answer 2', ['user:nonstream:second']]]); assert.deepEqual(frames.filter(frame => frame.event === 'turn_end').map(frame => frame.turn_id), ['nonstream:first']);
    const facts = await store.state.projectHistory('websocket:nonstream-followup', reader => reader.allFacts()); assert.deepEqual(facts.find(fact => fact.kind === 'answer')!.content.response_input_ids, ['user:nonstream:second']);
  } finally { release(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
