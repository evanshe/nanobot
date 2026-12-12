import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { AgentRunner, ToolRegistry, WorkspaceFiles, createFileTools, createShellTool, createHttpTool, OutboundNetworkPolicy, buildWorkspaceScope, withWorkspaceScope } from '@nanobot/runtime';
import type { ChatResponse, ChatToolCall, AgentCheckpoint, AgentRunSpec } from '@nanobot/runtime';
const call = (name: string, args: Record<string, string>): ChatToolCall => ({ id: name, name, arguments: args, extra_content: null, provider_specific_fields: null, function_provider_specific_fields: null });
const frame = (content: string | null, toolCalls: ChatToolCall[] = []): ChatResponse => ({ content, tool_calls: toolCalls, reasoning_content: null, finish_reason: toolCalls.length ? 'tool_calls' : 'stop', usage: null });

test('Runner executes scoped real file, sandbox and HTTP tools then feeds results to the model', { skip: process.platform !== 'linux' ? 'Linux pilot acceptance' : false }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-policy-')), workspace = join(directory, 'workspace'), media = join(directory, 'media');
  await Promise.all([mkdir(workspace), mkdir(media)]);
  const server = createServer((_request, response) => { response.setHeader('content-type', 'text/plain'); response.end('controlled HTTP evidence'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
  const registry = new ToolRegistry([
    ...createFileTools(new WorkspaceFiles({ workspace, allowedDirectory: workspace, mediaDirectory: media, builtinSkillsDirectory: join(directory, 'builtin') })),
    createShellTool({ workspace, mediaDirectory: media, sandbox: 'bwrap', restrictToWorkspace: true }),
    createHttpTool({ policy: new OutboundNetworkPolicy({ allowedCidrs: ['127.0.0.1/32'] }) }),
  ]);
  const checkpoints: AgentCheckpoint[] = []; let requests = 0;
  const spec: AgentRunSpec = { initialMessages: [{ role: 'user', content: 'synthetic policy acceptance' }], modelName: 'fixed-model', tools: registry, maxIterations: 3, maxToolResultChars: 10000, concurrentTools: true, onCheckpoint: async value => { checkpoints.push(value); }, model: { chatStream: async request => {
    if (requests++ === 0) return frame(null, [call('write_file', { path: 'artifact.txt', content: 'controlled file evidence' }), call('read_file', { path: 'artifact.txt' }), call('exec', { command: 'cat artifact.txt' }), call('web_fetch', { url: `http://127.0.0.1:${address.port}/` }), { ...call('write_file', { path: '../denied.txt', content: 'must not happen' }), id: 'denied-write' }]);
    const results = request.messages.filter(message => message.role === 'tool');
    assert.equal(results.length, 5); assert.match(String(results[1].content), /controlled file evidence/); assert.match(String(results[2].content), /Exit code: 0/); assert.match(String(results[3].content), /untrusted/); assert.match(String(results[4].content), /outside allowed directory/);
    return frame('verified synthetic results');
  } } };
  try {
    const scope = await buildWorkspaceScope(workspace, 'restricted', { environment: {} });
    const result = await withWorkspaceScope(scope, () => new AgentRunner().run(spec));
    assert.equal(result.final_content, 'verified synthetic results'); assert.equal(requests, 2);
    assert.equal(await readFile(join(workspace, 'artifact.txt'), 'utf8'), 'controlled file evidence'); await assert.rejects(readFile(join(directory, 'denied.txt')), { code: 'ENOENT' });
    assert.equal(checkpoints.find(value => value.phase === 'tools_completed')?.completed_tool_results.length, 5);
    const blocked: AgentRunSpec = { ...spec, model: { chatStream: async () => frame(null, [call('write_file', { path: 'not-admitted.txt', content: 'must not happen' })]) }, onCheckpoint: async value => { if (value.phase === 'awaiting_tools') throw new Error('synthetic persistence failure'); } };
    await assert.rejects(new AgentRunner().run(blocked), /synthetic persistence failure/); await assert.rejects(readFile(join(workspace, 'not-admitted.txt')), { code: 'ENOENT' });
  } finally { await registry.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});
