import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentLoop, ContextBuilder, MessageBus, GatewayChat, openSessionStore, RuntimeBusyError } from '@nanobot/runtime';
import { commitStatusDisplay } from '../src/gateway/command-display.ts';
import type { AgentRuntime, ConfigObject } from '@nanobot/runtime';
for (const control of ['close', 'delete', 'disconnect'] as const) test(`priority status ${control} revokes preparation without ghost session, model or late reply`, { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-status-cancel-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin'); await mkdir(workspace); await mkdir(builtin); const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'state') }), bus = new MessageBus<AgentRuntime>(); let calls = 0;
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic-model', maxTokens: 32, temperature: 0, contextWindowTokens: 10000, model: { chatStream: async () => { calls++; throw new Error('status cannot invoke a model'); } } }) });
  let entered!: () => void; const reached = new Promise<void>(resolve => { entered = resolve; }); const frames: ConfigObject[] = [], peer = { send(frame: ConfigObject) { frames.push(frame); } }, chat = new GatewayChat(loop, store.state, bus, { statusCommands: { prepare: async (_session, _active, _locale, signal) => { entered(); await new Promise<void>((_resolve, reject) => { if (signal!.aborted) reject(signal!.reason); else signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }); }); throw new Error('must be aborted'); } } }), id = 'status-cancel-' + control, key = 'websocket:' + id;
  try {
    if (control === 'delete') await store.state.get(key);
    const task = chat.dispatch(peer, 'synthetic', id, { type: 'message', content: '/status', turn_id: 'status:blocked', webui: true }), settled = task.then(() => null, error => error); await reached; assert.throws(() => bus.admission.pauseIfIdle(() => false), RuntimeBusyError);
    await assert.rejects(chat.dispatch(peer, 'synthetic', id, { type: 'message', content: '/status', turn_id: 'status:blocked' }), /active|admitted/);
    if (control === 'close') await chat.close(); else if (control === 'delete') assert.equal((await chat.deleteSession(key)).deleted, true); else chat.detach(peer);
    assert.ok(await settled instanceof Error); assert.equal(calls, 0); assert.equal(frames.some(frame => frame.event === 'message' || frame.event === 'message_accepted'), false); assert.equal(await store.state.read(key), null);
  } finally { await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});


test('status cancellation before admission is write-free; accepted hidden display commits drain atomically', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-status-queued-')), workspace = join(directory, 'workspace'); await mkdir(workspace); const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'state') });
  try {
    const session = await store.state.getWithInitialMetadata('websocket:hidden-status', { _webui_preset_draft: true }); const early = new AbortController(); early.abort(new Error('synthetic early cancellation')); await assert.rejects(commitStatusDisplay(store.state, session, { event: { kind: 'command_result', command: '/status', parts: [] }, text: 'synthetic status', selection: null }, '/status', 'status:early', early.signal), /synthetic early cancellation/); assert.equal((await store.state.read(session.key))!.metadata._webui_preset_draft, true); assert.deepEqual(await store.state.projectHistory(session.key, reader => reader.allFacts()), []); let entered!: () => void, release!: () => void; const reached = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; }), held = store.state.projectHistory(session.key, async () => { entered(); await gate; }); await reached;
    const controller = new AbortController(), pending = commitStatusDisplay(store.state, session, { event: { kind: 'command_result', command: '/status', parts: [] }, text: 'synthetic status', selection: null }, '/status', 'status:queued', controller.signal), rejected = assert.rejects(pending, /synthetic cancellation/); controller.abort(new Error('synthetic cancellation')); release(); await held; await rejected;
    assert.equal((await store.state.read(session.key))!.metadata._webui_preset_draft, undefined); const facts = await store.state.projectHistory(session.key, reader => reader.allFacts()); assert.deepEqual(facts.map(fact => fact.kind), ['input', 'answer']); assert.equal((await store.state.read(session.key))!.messages.length, 0);
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});
