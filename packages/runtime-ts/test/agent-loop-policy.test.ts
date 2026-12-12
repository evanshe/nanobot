import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentLoop, ContextBuilder, MessageBus, openSessionStore, WorkspaceFiles, ToolRegistry, createFileTools, buildWorkspaceScope, withWorkspaceScope } from '@nanobot/runtime';
import type { AgentRuntime, AgentModel, AgentLoopOptions, ChatResponse, ChatToolCall, ConfigObject } from '@nanobot/runtime';
const frame = (content: string | null, tool_calls: ChatToolCall[] = []): ChatResponse => ({ content, finish_reason: tool_calls.length ? 'tool_calls' : 'stop', reasoning_content: null, tool_calls, usage: null });
const call = (name: string, args: ConfigObject, id = name): ChatToolCall => ({ id, name, arguments: args, extra_content: null, provider_specific_fields: null, function_provider_specific_fields: null });
async function fixture(run: (directory: string, agent: string, project: string, builtin: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-loop-policy-')), agent = join(directory, 'agent'), project = join(directory, 'project'), builtin = join(directory, 'builtin');
  try { await Promise.all([mkdir(agent), mkdir(project), mkdir(builtin)]); await writeFile(join(project, 'AGENTS.md'), 'SYNTHETIC_PROJECT_B'); await run(directory, agent, project, builtin); }
  finally { await rm(directory, { recursive: true, force: true }); }
}
async function create(directory: string, agent: string, builtin: string, model: AgentModel, options: Partial<AgentLoopOptions> = {}) {
  const store = await openSessionStore({ workspace: agent, sessionsRoot: join(directory, 'sessions') }), registry = new ToolRegistry(createFileTools(new WorkspaceFiles({ workspace: agent, allowedDirectory: agent, mediaDirectory: join(directory, 'media'), builtinSkillsDirectory: builtin })));
  const loop = new AgentLoop({ bus: new MessageBus<AgentRuntime>(), state: store.state, context: new ContextBuilder(agent, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: registry, maxIterations: 4, maxToolResultChars: 10000, runtimeForSession: async () => ({ runtimeId: 'fixed', modelName: 'fixed', model, maxTokens: 32, temperature: 0, contextWindowTokens: 100000 }), ...options });
  return { loop, store, registry, async close() { await loop.close(); await registry.close(); await store.close(); } };
}
for (const selection of ['direct project', 'project resolver', 'persisted websocket metadata']) test(`normal loop binds prompt and actual file tools to ${selection}`, async () => fixture(async (directory, agent, project, builtin) => {
  let writes = 0;
  const model: AgentModel = { chatStream: async request => {
    assert.match(String(request.messages[0].content), /SYNTHETIC_PROJECT_B/);
    if (request.messages.at(-1)?.role === 'tool') return frame('done');
    return frame(null, [call('write_file', { path: `demo-${++writes}`, content: 'controlled project write' })]);
  } };
  const overrides = selection === 'project resolver' ? { resolveProject: async () => project } : {};
  let runtime = await create(directory, agent, builtin, model, overrides);
  try {
    await runtime.loop.processDirect('write once', { sessionKey: 'websocket:scope', channel: 'websocket', ...(selection === 'direct project' ? { projectWorkspace: project } : {}), ...(selection === 'persisted websocket metadata' ? { metadata: { workspace_scope: { project_path: project, access_mode: 'restricted' } } } : {}) });
    assert.equal(await readFile(join(project, 'demo-1'), 'utf8'), 'controlled project write'); await assert.rejects(readFile(join(agent, 'demo-1')), { code: 'ENOENT' });
    if (selection === 'persisted websocket metadata') {
      assert.deepEqual((await runtime.store.state.get('websocket:scope')).metadata.workspace_scope, { project_path: project, access_mode: 'restricted' });
      await runtime.close(); runtime = await create(directory, agent, builtin, model);
      await runtime.loop.processDirect('write after reopen', { sessionKey: 'websocket:scope', channel: 'websocket' });
      assert.equal(await readFile(join(project, 'demo-2'), 'utf8'), 'controlled project write'); await assert.rejects(readFile(join(agent, 'demo-2')), { code: 'ENOENT' });
    }
  } finally { await runtime.close(); }
}));

for (const difference of ['project', 'access mode']) test(`queued ${difference} changes form a FIFO injection barrier`, async () => fixture(async (directory, agent, project, builtin) => {
  const target = difference === 'project' ? project : agent;
  let started!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { started = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const requests: string[] = [];
  const runtime = await create(directory, agent, builtin, { chatStream: async request => {
    const last = request.messages.at(-1)!; requests.push(String(last.content));
    if (last.role === 'tool') return frame('second answer');
    if (last.content === 'first input') { started(); await held; return frame('first answer'); }
    return frame(null, [call('write_file', { path: 'sample', content: 'second scope' }), call('write_file', { path: '../outside', content: 'must be denied' }, 'escape')]);
  } });
  try {
    const firstScope = await buildWorkspaceScope(agent, 'full', { sourceChannel: 'websocket', environment: {} }), secondScope = await buildWorkspaceScope(target, 'restricted', { sourceChannel: 'websocket', environment: {} });
    const first = withWorkspaceScope(firstScope, () => runtime.loop.processDirect('first input', { sessionKey: 'websocket:barrier', channel: 'websocket', allowInjection: true }));
    await reached;
    const second = withWorkspaceScope(secondScope, () => runtime.loop.processDirect('second input', { sessionKey: 'websocket:barrier', channel: 'websocket', allowInjection: true }));
    for (let attempt = 0; attempt < 100; attempt++) {
      const row = await runtime.store.state.read('websocket:barrier');
      if (Array.isArray(row?.metadata.pending_user_followups) && row.metadata.pending_user_followups.length) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    release();
    assert.equal((await first)?.content, 'first answer'); assert.equal((await second)?.content, 'second answer');
    assert.equal(await readFile(join(target, 'sample'), 'utf8'), 'second scope');
    if (target !== agent) await assert.rejects(readFile(join(agent, 'sample')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(directory, 'outside')), { code: 'ENOENT' });
    assert.deepEqual(requests.slice(0, 2), ['first input', 'second input']);
  } finally { release(); await runtime.close(); }
}));

for (const hasCron of [false, true]) test(`temporary loop excludes memory file capabilities with cron=${hasCron}`, async () => fixture(async (directory, agent, _project, builtin) => {
  const protectedPaths = ['SOUL.md', 'USER.md', 'memory/MEMORY.md', 'skills/memory/SKILL.md'].map(path => join(agent, path)); protectedPaths.push(join(builtin, 'memory/SKILL.md'));
  for (const [index, path] of protectedPaths.entries()) { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, `PRIVATE_MEMORY_${index}`); }
  await writeFile(join(agent, 'HEARTBEAT.md'), 'synthetic heartbeat');
  const requests: import('@nanobot/runtime').ChatRequest[] = [];
  const runtime = await create(directory, agent, builtin, { chatStream: async request => {
    requests.push(structuredClone(request));
    if (request.messages.at(-1)?.role === 'tool') return frame('done');
    if (request.messages.at(-1)?.content === 'durable verify') return frame(null, [call('read_file', { path: protectedPaths[0] })]);
    return frame(null, [...protectedPaths.map((path, index) => call('read_file', { path }, `private-${index}`)), call('write_file', { path: 'HEARTBEAT.md', content: 'changed heartbeat' }), call('read_file', { path: 'HEARTBEAT.md' }), call('write_file', { path: protectedPaths[0], content: 'must not replace private data' }, 'private-write')]);
  } });
  if (hasCron) runtime.registry.register({ name: 'cron', description: 'synthetic enabled capability', parameters: { type: 'object' }, execute: async () => ({ status: 'ok', content: 'unused' }) });
  try {
    const before = await runtime.store.state.get('cli:privacy'), scope = await buildWorkspaceScope(agent, 'full', { environment: {} });
    await withWorkspaceScope(scope, () => runtime.loop.processDirect('temporary input', { sessionKey: 'cli:privacy', ephemeral: true }));
    assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_MEMORY_/);
    const results = requests[1].messages.filter(message => message.role === 'tool');
    for (const result of results.slice(0, protectedPaths.length)) assert.match(String(result.content), /not available in this session/);
    assert.equal(await readFile(join(agent, 'HEARTBEAT.md'), 'utf8'), hasCron ? 'changed heartbeat' : 'synthetic heartbeat');
    if (!hasCron) assert.match(String(results[protectedPaths.length].content), /read-only/);
    assert.match(String(results[protectedPaths.length + 1]?.content), /heartbeat/);
    assert.match(String(results.at(-1)?.content), /not available in this session/);
    assert.equal(await readFile(protectedPaths[0], 'utf8'), 'PRIVATE_MEMORY_0');
    assert.deepEqual(await runtime.store.state.get('cli:privacy'), before);
    assert.equal((await runtime.store.state.listSessions()).filter(session => session.key.startsWith('temporary:')).length, 0);
    await withWorkspaceScope(scope, () => runtime.loop.processDirect('durable verify', { sessionKey: 'cli:privacy' }));
    assert.match(JSON.stringify(requests.at(-1)), /PRIVATE_MEMORY_0/);
  } finally { await runtime.close(); }
}));
