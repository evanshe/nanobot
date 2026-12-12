import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentLoop, ContextBuilder, MessageBus, openSessionStore, WorkspaceFiles, ToolRegistry, createFileTools } from '@nanobot/runtime';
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
