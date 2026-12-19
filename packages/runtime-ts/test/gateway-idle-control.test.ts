import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentLoop, ContextBuilder, MessageBus, GatewayChat, GatewayReadError, openSessionStore } from '@nanobot/runtime';
import type { AgentRuntime, ConfigObject } from '@nanobot/runtime';
import { GatewayTemporaryChats } from '../src/gateway/temporary.ts';
test('idle exclusive admission refuses writes before storage and closes private owners without loop admission', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-idle-control-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin'); await mkdir(workspace); await mkdir(builtin);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>(); let calls = 0;
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', maxTokens: 32, temperature: 0, contextWindowTokens: 10000, model: { chatStream: async () => { calls++; throw new Error('paused work must not run'); } } }) }), chat = new GatewayChat(loop, store.state, bus), temporary = new GatewayTemporaryChats(loop, store.state, workspace, bus), frames: ConfigObject[] = [], peer = { send(frame: ConfigObject) { frames.push(frame); } }; let resume: (() => void) | undefined;
  try {
    const durable = await store.state.get('websocket:known'); await store.state.prepareInput(durable); const first = await temporary.create(peer, true), second = await temporary.create(peer, true); resume = bus.admission.pauseIfIdle(() => false);
    await assert.rejects(chat.dispatch(peer, 'synthetic', 'new', { type: 'new_chat' }), error => error instanceof GatewayReadError && error.status === 503); await assert.rejects(chat.dispatch(peer, 'synthetic', 'new', { type: 'message', content: 'blocked', turn_id: 'blocked' }), error => error instanceof GatewayReadError && error.status === 503); await assert.rejects(chat.dispatch(peer, 'synthetic', 'known', { type: 'message', content: '/stop' }), error => error instanceof GatewayReadError && error.status === 503); await chat.dispatch(peer, 'synthetic', 'known', { type: 'attach' }); assert.equal(frames.some(frame => frame.event === 'attached'), true);
    await assert.rejects(temporary.create(peer, true), error => error instanceof GatewayReadError && error.status === 503); let receipts = 0; assert.throws(() => temporary.message(peer, first, 'private blocked', { onAccepted() { receipts++; } }), error => error instanceof GatewayReadError && error.status === 503); assert.throws(() => temporary.message(peer, first, '/stop'), error => error instanceof GatewayReadError && error.status === 503); assert.equal(receipts, 0);
    await temporary.discard(peer, first); await temporary.close(); assert.equal(await store.state.read('websocket:' + first), null); assert.equal(await store.state.read('websocket:' + second), null); assert.deepEqual((await store.state.snapshot(snapshot => snapshot.all('SELECT key FROM sessions'))).map(row => row.key), ['websocket:known']); assert.deepEqual(await store.state.snapshot(snapshot => snapshot.all('SELECT 1 FROM history_entries')), []); assert.equal(calls, 0); resume(); resume = undefined;
  } finally { resume?.(); await temporary.close(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
