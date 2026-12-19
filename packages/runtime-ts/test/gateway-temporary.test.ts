import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentLoop, ContextBuilder, MessageBus, WorkspaceScopeResolver, currentWorkspaceScope, openSessionStore } from '@nanobot/runtime';
import type { AgentRuntime, ChatRequest, ChatResponse } from '@nanobot/runtime';
import { GatewayTemporaryChats } from '../src/gateway/temporary.ts';
test('internal WebUI temporary owner isolates memory, restricts scope, disables background tools and cancels disposal', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-temporary-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin');
  await mkdir(workspace); await mkdir(builtin); await mkdir(join(workspace, 'memory'));
  for (const path of ['SOUL.md', 'USER.md', 'memory/MEMORY.md']) await writeFile(join(workspace, path), 'SYNTHETIC_PRIVATE_MEMORY');
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>(), requests: ChatRequest[] = [];
  let block = false, reached!: () => void; const started = new Promise<void>(resolve => { reached = resolve; });
  const definitions = ['echo', 'create_goal', 'update_goal', 'subagent', 'cron'].map(name => ({ type: 'function', function: { name, description: 'Synthetic local test tool', parameters: { type: 'object', properties: {} } } }));
  const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), workspaceScopes: new WorkspaceScopeResolver({ defaultWorkspace: workspace, defaultRestrictToWorkspace: false }), tools: { definitions, validate: () => [], execute: async () => { throw new Error('test never executes tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', maxTokens: 32, temperature: 0, contextWindowTokens: 10000, model: { chatStream: async (request, _callbacks, signal) => {
    assert.equal(currentWorkspaceScope()?.accessMode, 'restricted'); assert.equal(currentWorkspaceScope()?.projectPath, workspace);
    requests.push(structuredClone(request));
    if (block) { reached(); return new Promise<ChatResponse>((_resolve, reject) => { signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }); }); }
    return { content: 'synthetic temporary answer', reasoning_content: null, finish_reason: 'stop', tool_calls: [], usage: null };
  } } }) });
  const temporary = new GatewayTemporaryChats(loop, store.state, workspace), owner = {}, other = {};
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
  } finally { await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
