import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentLoop, ContextBuilder, MessageBus, openSessionStore, RuntimeBusyError } from '@nanobot/runtime';
import type { AgentRuntime, ConfigObject } from '@nanobot/runtime';
import { GatewayTemporaryChats } from '../src/gateway/temporary.ts';
for (const phase of ['read', 'receipt'] as const) for (const control of ['stop', 'discard', 'close'] as const) test(`temporary ${control} prevents model admission across ${phase} boundary`, { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-temporary-cancel-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin'); await mkdir(workspace); await mkdir(builtin);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>(); let calls = 0;
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', maxTokens: 32, temperature: 0, contextWindowTokens: 10000, model: { chatStream: async () => { calls++; return { content: 'must not execute', finish_reason: 'stop', reasoning_content: null, tool_calls: [], usage: null }; } } }) }), temporary = new GatewayTemporaryChats(loop, store.state, workspace, bus);
  let id = '', action: Promise<void> | undefined, release!: () => void, reached!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { reached = resolve; }), frames: ConfigObject[] = [];
  const runControl = () => action = control === 'close' ? temporary.close() : temporary.dispatch(peer, true, control === 'stop' ? { type: 'message', chat_id: id, content: '/stop', turn_id: 'control:1' } : { type: 'discard_temporary_chat', chat_id: id });
  const peer = { send(frame: ConfigObject) { frames.push(frame); if (phase === 'receipt' && frame.event === 'message_accepted' && frame.turn_id === 'pending:1') { runControl(); reached(); } } };
  try {
    await temporary.dispatch(peer, true, { type: 'new_temporary_chat' }); id = String(frames[0].chat_id);
    if (phase === 'read') { const original = store.state.read.bind(store.state); let held = false; store.state.read = async (...args: Parameters<typeof original>) => { const result = await original(...args); if (!held && args[0] === `websocket:${id}`) { held = true; reached(); await gate; } return result; }; }
    const pending = temporary.dispatch(peer, true, { type: 'message', chat_id: id, content: 'synthetic private pending input', turn_id: 'pending:1' }); await entered; assert.equal(calls, 0); assert.throws(() => bus.admission.pauseIfIdle(() => false), RuntimeBusyError); if (phase === 'read') runControl(); release(); await pending; await action;
    assert.equal(calls, 0); assert.deepEqual(await store.state.snapshot(snapshot => snapshot.all('SELECT key FROM sessions')), []); assert.deepEqual(await store.state.snapshot(snapshot => snapshot.all('SELECT session_key FROM history_entries')), []);
    assert.equal(frames.filter(frame => frame.event === 'message_accepted' && frame.turn_id === 'pending:1').length, phase === 'receipt' ? 1 : 0);
    if (control === 'stop') { assert.equal(frames.find(frame => frame.turn_id === 'control:1')?.starts_turn, false); assert.equal(frames.filter(frame => frame.event === 'turn_end' && frame.turn_id === 'pending:1' && frame.outcome === 'cancelled').length, phase === 'receipt' ? 1 : 0); assert.equal((await store.state.read(`websocket:${id}`))?.messages.length, 0); }
    else { assert.equal(await store.state.read(`websocket:${id}`), null); assert.equal(frames.some(frame => frame.event === 'turn_end'), false); }
    assert.equal(frames.some(frame => frame.event === 'message'), false);
  } finally { release(); await temporary.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
