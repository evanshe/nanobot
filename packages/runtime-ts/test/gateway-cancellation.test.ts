import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentLoop, ContextBuilder, MessageBus, GatewayChat, openSessionStore, GatewayReadError, RuntimeBusyError } from '@nanobot/runtime';
import type { AgentRuntime, ConfigObject } from '@nanobot/runtime';
for (const phase of ['prepare', 'history'] as const) for (const control of ['stop', 'close', 'delete'] as const) test(`gateway ${control} cancels across ${phase} persistence before loop registration`, { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-gateway-cancel-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin'); await mkdir(workspace); await mkdir(builtin);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>(); let calls = 0;
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', maxTokens: 32, temperature: 0, contextWindowTokens: 10000, model: { chatStream: async () => { calls++; return { content: 'must not execute', finish_reason: 'stop', reasoning_content: null, tool_calls: [], usage: null }; } } }) }), chat = new GatewayChat(loop, store.state, bus);
  let reached!: () => void, release!: () => void, stopping!: () => void; const entered = new Promise<void>(resolve => { reached = resolve; }), gate = new Promise<void>(resolve => { release = resolve; }), stopCalled = new Promise<void>(resolve => { stopping = resolve; });
  const originalStop = loop.stopSession.bind(loop); loop.stopSession = (...args: Parameters<typeof originalStop>) => { stopping(); return originalStop(...args); };
  if (phase === 'prepare') { const original = store.state.prepareInput.bind(store.state); store.state.prepareInput = async (...args: Parameters<typeof original>) => { await original(...args); reached(); await gate; }; }
  else { const original = store.state.appendHistory.bind(store.state); let held = false; store.state.appendHistory = async (...args: Parameters<typeof original>) => { const result = await original(...args); if (!held && args[1].some(fact => fact.kind === 'input')) { held = true; reached(); await gate; } return result; }; }
  const frames: ConfigObject[] = [], peer = { send(frame: ConfigObject) { frames.push(frame); } }, id = `cancel-${control}-${phase}`, key = `websocket:${id}`;
  try {
    const input = chat.dispatch(peer, 'synthetic', id, { type: 'message', content: 'synthetic pending input', turn_id: 'pending:1' }); const settled = input.then(() => null, error => error); await entered; assert.equal(calls, 0); assert.throws(() => bus.admission.pauseIfIdle(() => false), RuntimeBusyError);
    const action = control === 'stop' ? chat.dispatch(peer, 'synthetic', id, { type: 'message', content: '/stop', webui: true, turn_id: 'stop:1' }) : control === 'close' ? chat.close() : chat.deleteSession(key);
    await stopCalled; release(); const result = await settled; await action;
    if (phase === 'prepare') { assert.ok(result instanceof GatewayReadError); assert.equal(result.status, 409); assert.equal(frames.some(frame => frame.turn_id === 'pending:1' && frame.event === 'message_accepted'), false); }
    else { assert.equal(result, null); assert.equal(frames.filter(frame => frame.event === 'message_accepted' && frame.turn_id === 'pending:1').length, 1); assert.equal(frames.filter(frame => frame.event === 'turn_end' && frame.outcome === 'cancelled').length, 1); }
    assert.equal(calls, 0);
    if (control === 'delete') assert.equal(await store.state.read(key), null);
    else {
      const rows = await store.state.snapshot(snapshot => snapshot.all('SELECT record FROM history_entries WHERE session_key=?', [key])), facts = rows.map(row => JSON.parse(String(row.record)));
      assert.equal(facts.filter(fact => fact.kind === 'input').length, phase === 'history' ? 1 : 0); assert.equal(facts.filter(fact => fact.kind === 'completion' && fact.content.outcome === 'cancelled').length, phase === 'history' ? 1 : 0);
    }
    if (control === 'stop') assert.equal(frames.find(frame => frame.turn_id === 'stop:1')?.starts_turn, false);
  } finally { release(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
