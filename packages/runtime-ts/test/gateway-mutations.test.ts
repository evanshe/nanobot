import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentLoop, ContextBuilder, MessageBus, GatewayChat, openSessionStore, saveConfig } from '@nanobot/runtime';
import type { AgentRuntime, ChatResponse, ConfigObject } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { GatewayMutations } from '../src/gateway/mutations.ts';
test('internal trusted WebUI deletion cancels and settles a live turn once, correlates replay and preserves protected sessions', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-mutations-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin'); await mkdir(workspace); await mkdir(builtin);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>();
  let calls = 0, automationChecks = 0, started!: () => void; const reached = new Promise<void>(resolve => { started = resolve; });
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', maxTokens: 32, temperature: 0, contextWindowTokens: 10000, model: { chatStream: async (_request, _callbacks, signal) => { calls++; started(); return new Promise<ChatResponse>((_resolve, reject) => { signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }); }); } } }) });
  const configuration = new GatewayConfiguration(join(directory, 'config.json'), { home: directory, userHome: directory, env: {}, timezone: 'UTC' }); await configuration.run(async config => { config.data.agents.defaults.workspace = workspace; await saveConfig(config); }); const settings = await GatewaySettings.create(configuration, { version: '0.4.2', developmentRuntimeUpdates: true, developmentProviderUpdates: true, activeProviderKeys: ['openai'] });
  const chat = new GatewayChat(loop, store.state, bus), owner = new GatewayMutations(chat, { admission: bus.admission, settings, hasAutomations: async key => { automationChecks++; return key === 'websocket:protected'; } });
  try {
    const frames: ConfigObject[] = [], peer = { send(frame: ConfigObject) { frames.push(frame); } };
    const turn = chat.dispatch(peer, 'synthetic', 'synthetic', { type: 'message', content: 'blocked synthetic input', turn_id: 'blocked:1' }); await reached;
    const request: ConfigObject = { type: 'webui_request', request_id: 'delete:1', action: 'session.delete', payload: { key: 'websocket:synthetic', delete_automations: false } };
    const denied = await owner.request(false, request); assert.equal((denied.error as ConfigObject).status, 403); assert.equal(automationChecks, 0);
    const [first, replay] = await Promise.all([owner.request(true, request), owner.request(true, { ...request, payload: { delete_automations: false, key: 'websocket:synthetic' } })]);
    assert.deepEqual(first, { event: 'webui_response', request_id: 'delete:1', ok: true, result: { deleted: true } }); assert.deepEqual(replay, first); assert.equal(automationChecks, 1);
    await turn; assert.equal(calls, 1); assert.equal(frames.filter(frame => frame.event === 'turn_end')[0].outcome, 'cancelled');
    assert.equal(await store.state.read('websocket:synthetic'), null);
    assert.equal((await store.state.snapshot(snapshot => snapshot.all('SELECT 1 FROM history_entries WHERE session_key=?', ['websocket:synthetic']))).length, 0);
    const conflict = await owner.request(true, { ...request, payload: { key: 'websocket:other' } }); assert.equal((conflict.error as ConfigObject).status, 409);
    const protectedSession = await store.state.get('websocket:protected'); await store.state.prepareInput(protectedSession);
    const protectedResult = await owner.request(true, { ...request, request_id: 'delete:protected', payload: { key: 'websocket:protected', delete_automations: true } }); assert.equal((protectedResult.error as ConfigObject).status, 501); assert.ok(await store.state.read('websocket:protected'));
    const privateSession = await store.state.get('websocket:private'); privateSession.metadata.session_type = 'subagent'; await store.state.prepareInput(privateSession);
    const privateResult = await owner.request(true, { ...request, request_id: 'delete:private', payload: { key: 'websocket:private' } }); assert.equal((privateResult.error as ConfigObject).status, 404); assert.ok(await store.state.read('websocket:private'));
    const recovery = await owner.request(true, { ...request, request_id: 'recovery:disabled', action: 'recovery.continue', payload: {} }); assert.equal((recovery.error as ConfigObject).status, 501);
    const pause = bus.admission.pauseIfIdle(() => false);
    const maintenance = await owner.request(true, { ...request, request_id: 'delete:maintenance', payload: { key: 'websocket:protected2' } }); assert.equal((maintenance.error as ConfigObject).status, 503); pause();
    const patch = { type: 'webui_request', request_id: 'settings:1', action: 'settings.runtime_config.update', payload: { values: { 'agents.defaults.max_tool_iterations': 7 } } };
    assert.equal(((await owner.request(false, patch)).error as ConfigObject).status, 403); const [updated, repeated] = await Promise.all([owner.request(true, patch), owner.request(true, patch)]); assert.equal(updated.ok, true); assert.equal(updated.request_id, 'settings:1'); assert.deepEqual(updated, repeated);
    await owner.request(true, { ...patch, request_id: 'settings:2', payload: { values: { 'agents.defaults.max_tool_iterations': 8 } } }); assert.deepEqual(await owner.request(true, patch), updated); assert.equal(((await settings.read()).runtime_config as ConfigObject)['agents.defaults.max_tool_iterations'], 8); assert.equal((updated.result as ConfigObject).requires_restart, true);
    assert.equal(((await owner.request(true, { ...patch, payload: { values: { 'agents.defaults.max_tool_iterations': 9 } } })).error as ConfigObject).status, 409);
    const createProvider = { type: 'webui_request', request_id: 'provider:1', action: 'settings.provider.create', payload: { name: 'Synthetic cached provider', apiBase: 'http://127.0.0.1:1/v1' } }; assert.equal(((await owner.request(false, createProvider)).error as ConfigObject).status, 403); const firstProvider = await owner.request(true, createProvider); assert.equal(firstProvider.ok, true); const providerKey = (firstProvider.result as ConfigObject).created_provider; assert.equal(typeof providerKey, 'string'); await owner.request(true, { ...createProvider, request_id: 'provider:2', action: 'settings.provider.update', payload: { provider: providerKey, displayName: 'Renamed cached provider' } }); assert.deepEqual(await owner.request(true, createProvider), firstProvider); assert.equal(((await settings.read()).providers as ConfigObject[]).find(row => row.name === providerKey)?.label, 'Renamed cached provider'); assert.equal(((await owner.request(true, { ...createProvider, payload: { ...createProvider.payload, name: 'conflicting provider' } })).error as ConfigObject).status, 409); assert.equal(calls, 1);

  } finally { await owner.drain(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
