import assert from 'node:assert/strict';
import sqlite3 from 'sqlite3';
import { test } from 'node:test';
import { appendFile, mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { AgentLoop, ContextBuilder, MessageBus, RuntimeBusyError, SqliteDriver, openSessionStore, InboundMessage, pendingFollowups } from '@nanobot/runtime';
import { WorkspaceScope, withWorkspaceScope } from '../src/security/workspace.ts';
import type { AgentLoopOptions, AgentRuntime, AgentModel, AgentTools, ChatRequest, ChatResponse, ChatToolCall, ConfigObject } from '@nanobot/runtime';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const definition: ConfigObject = { type: 'function', function: { name: 'echo', description: 'Synthetic output.', parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] } } };
const toolCall: ChatToolCall = { id: 'call', name: 'echo', arguments: { value: 'synthetic' }, extra_content: null, provider_specific_fields: null, function_provider_specific_fields: null };
const frame = (content: string | null, tool_calls: ChatToolCall[] = []): ChatResponse => ({ content, finish_reason: 'stop', reasoning_content: null, tool_calls, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, cache_read_tokens: null, cache_write_tokens: null, reported_tokens: 2, estimated_tokens: 0, source: 'reported', generation_ms: 0, measured_output_tokens: 0, ttft_ms: 0, timed_requests: 0, context_tokens: 1, request_count: 1 } });
async function isolated(run: (directory: string, agent: string, builtin: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-loop-')), agent = join(directory, 'agent'), builtin = join(directory, 'builtin');
  try { await mkdir(agent); await mkdir(builtin); await mkdir(join(directory, 'home')); await writeFile(join(agent, 'AGENTS.md'), 'synthetic project rules'); await run(directory, agent, builtin); } finally { await rm(directory, { recursive: true, force: true }); }
}
const registry = (): AgentTools => ({ definitions: [definition], validate: (_name, args) => typeof args.value === 'string' ? [] : ['value must be a string'], execute: async () => ({ content: 'synthetic output', status: 'ok' }) });
async function create(directory: string, agent: string, builtin: string, model: AgentModel, tools = registry(), overrides: Partial<AgentLoopOptions> = {}) {
  const store = await openSessionStore({ workspace: agent, sessionsRoot: join(directory, 'node-sessions') }), bus = new MessageBus<AgentRuntime>();
  const loop = new AgentLoop({ bus, state: store.state, context: new ContextBuilder(agent, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools, runtimeForSession: async () => ({ runtimeId: 'synthetic-runtime', modelName: 'synthetic-model', model, maxTokens: 32, temperature: 0.7, contextWindowTokens: 100_000 }), maxIterations: 3, maxToolResultChars: 64, retry: { sleep: async () => {} }, ...overrides });
  return { store, bus, loop };
}
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === 'timestamp' ? '<generated>' : key === 'latency_ms' ? '<latency>' : normalize(item)]));
  return value;
}
async function oracle(input: object, home: string) {
  const child = spawn(process.env.NANOBOT_TEST_PYTHON ?? join(root, '.venv/bin/python'), [fileURLToPath(new URL('./agent-loop-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home, PYTHONPATH: root } });
  let stdout = '', stderr = ''; child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; }); child.stdin.end(JSON.stringify({ ...input, node_identity: `Node ${process.versions.node}` })); const [status] = await once(child, 'close'); assert.equal(status, 0, stderr); return JSON.parse(stdout);
}
test('normal direct loop persists a tool turn, reopens and captures the same next request as Python', { timeout: 20_000 }, async () => isolated(async (directory, agent, builtin) => {
  const responses = [frame('working', [toolCall]), frame('first done'), frame('second done')], requests: ChatRequest[] = [], outputs: string[] = []; let index = 0;
  const model: AgentModel = { chatStream: async request => { requests.push(structuredClone(request)); return responses[index++]; } };
  let runtime = await create(directory, agent, builtin, model), generation = '';
  try { outputs.push((await runtime.loop.processDirect('first'))!.content); generation = (await runtime.store.state.get('cli:direct')).generation; } finally { await runtime.loop.close(); await runtime.store.close(); }
  runtime = await create(directory, agent, builtin, model);
  try {
    outputs.push((await runtime.loop.processDirect('second'))!.content); const session = await runtime.store.state.get('cli:direct'); assert.equal(session.generation, generation); assert.equal(session.metadata.pending_user_turn, undefined); assert.equal(session.metadata.runtime_checkpoint, undefined);
    const expected = await oracle({ agent, builtin, sessions: join(directory, 'python-sessions'), inputs: ['first', 'second'], responses }, join(directory, 'home'));
    assert.deepEqual(normalize({ requests: requests.map(request => ({ messages: request.messages, tools: request.tools ?? null, model: request.model, max_tokens: request.max_tokens, temperature: request.temperature, reasoning_effort: request.reasoning_effort ?? null })), outputs, messages: session.messages }), normalize(expected));
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));
test('same-session direct calls stay ordered while another session runs and maintenance sees accepted work', async () => isolated(async (directory, agent, builtin) => {
  let started!: () => void, release!: () => void; const reached = new Promise<void>(resolve => { started = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; }); const seen: string[] = [];
  const runtime = await create(directory, agent, builtin, { chatStream: async request => { const content = String(request.messages.at(-1)?.content); seen.push(content); if (content === 'first') { started(); await blocked; } return frame(`answer:${content}`); } });
  try {
    const first = runtime.loop.processDirect('first', { sessionKey: 'cli:a' }); await reached;
    const second = runtime.loop.processDirect('second', { sessionKey: 'cli:a' }), other = runtime.loop.processDirect('other', { sessionKey: 'cli:b' }); await other;
    assert.deepEqual(seen, ['first', 'other']); assert.throws(() => runtime.bus.admission.pauseIfIdle(() => false), RuntimeBusyError);
    release(); await Promise.all([first, second]); assert.deepEqual(seen, ['first', 'other', 'second']);
    assert.deepEqual((await runtime.store.state.get('cli:a')).messages.map(row => row.content), ['first', 'answer:first', 'second', 'answer:second']);
    const resume = runtime.bus.admission.pauseIfIdle(() => false); resume();
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
}));
test('temporary direct turns exclude durable messages and leave the parent store unchanged', async () => isolated(async (directory, agent, builtin) => {
  const requests: ChatRequest[] = [], runtime = await create(directory, agent, builtin, { chatStream: async request => { requests.push(request); return frame('answer'); } });
  try {
    await runtime.loop.processDirect('durable secret'); const before = await runtime.store.state.get('cli:direct');
    await runtime.loop.processDirect('temporary', { ephemeral: true }); const after = await runtime.store.state.get('cli:direct');
    assert.deepEqual(after, before); assert.doesNotMatch(JSON.stringify(requests[1].messages), /durable secret/); assert.match(String(requests[1].messages[0].content), /temporary session/);
    assert.equal((await runtime.store.state.listSessions()).filter(row => row.key.startsWith('temporary:')).length, 0);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));
test('a reset during a model request rejects its late checkpoint before any tool can execute', async () => isolated(async (directory, agent, builtin) => {
  let started!: () => void, release!: () => void, executed = 0; const reached = new Promise<void>(resolve => { started = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
  const tools = registry(); tools.execute = async () => { executed++; return { content: 'never', status: 'ok' }; };
  const runtime = await create(directory, agent, builtin, { chatStream: async () => { started(); await blocked; return frame(null, [toolCall]); } }, tools);
  try {
    const pending = runtime.loop.processDirect('old generation'); await reached; const old = (await runtime.store.state.get('cli:direct')).generation; await runtime.store.state.reset('cli:direct'); assert.equal(await runtime.loop.stopSession('cli:direct', { expectedGeneration: old }), 0); release(); await assert.rejects(pending, /replaced session/);
    const fresh = await runtime.store.state.get('cli:direct'); assert.notEqual(fresh.generation, old); assert.deepEqual(fresh.messages, []); assert.equal(executed, 0);
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
}));
async function seedCheckpoint(runtime: Awaited<ReturnType<typeof create>>, key = 'cli:recover') {
  const session = await runtime.store.state.get(key); session.messages.push({ role: 'user', content: 'original request', input_id: 'user:original' }); session.metadata.pending_user_turn = true;
  await runtime.store.state.prepareInput(session);
  await runtime.store.state.checkpointView(session, { phase: 'tools_completed', iteration: 0, model: 'synthetic-model', assistant_message: { role: 'assistant', content: '', tool_calls: [{ id: 'saved', type: 'function', function: { name: 'echo', arguments: '{}' } }] }, completed_tool_results: [{ role: 'tool', tool_call_id: 'saved', name: 'echo', content: 'actual saved result' }], pending_tool_calls: [], preceding_messages: [], provider_state_checkpoint_version: 'v1' });
  return session.generation;
}
test('recovery scan is read-only and concurrent same-session restores materialize one checkpoint', async () => isolated(async (directory, agent, builtin) => {
  let models = 0; const runtime = await create(directory, agent, builtin, { chatStream: async () => { models++; return frame('never'); } });
  try {
    const generation = await seedCheckpoint(runtime), before = await runtime.store.state.read('cli:recover');
    const candidates = await runtime.loop.scanRecovery('cli:'); assert.equal(candidates.length, 1); assert.equal(candidates[0].checkpointValid, true); assert.equal(candidates[0].requiresConfirmation, true);
    assert.deepEqual(await runtime.store.state.read('cli:recover'), before);
    assert.deepEqual(await Promise.all([runtime.loop.restoreSession('cli:recover'), runtime.loop.restoreSession('cli:recover')]), [true, false]);
    const saved = await runtime.store.state.get('cli:recover'); assert.deepEqual(saved.messages.map(row => row.role), ['user', 'assistant', 'tool']); assert.equal(saved.messages[2].content, 'actual saved result'); assert.equal(models, 0);
    await runtime.store.state.reset(saved.key); await assert.rejects(runtime.loop.restoreSession(saved.key, { expectedGeneration: generation }), /replaced session/);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));
for (const shutdown of [false, true]) test(`explicit stop and shutdown retain distinct checkpoint ownership: shutdown=${shutdown}`, async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, requests = 0; const reached = new Promise<void>(resolve => { entered = resolve; });
  const runtime = await create(directory, agent, builtin, { chatStream: async (_request, _callbacks, signal) => {
    if (++requests === 1) return frame(null, [toolCall]); entered(); await new Promise<never>((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })); throw new Error('unreachable');
  } });
  try {
    const pending = runtime.loop.processDirect('request'); await reached;
    const draft = await runtime.store.state.get('cli:direct');
    await runtime.store.state.queueFollowup(draft.key, new InboundMessage({ channel: 'websocket', chatId: 'direct', senderId: 'user', content: 'accepted follow-up', sessionKeyOverride: draft.key, sessionGeneration: draft.generation }));
    if (shutdown) await runtime.loop.close(); else assert.equal(await runtime.loop.stopSession(draft.key), 1);
    await assert.rejects(pending, shutdown ? /shutdown/ : /stopped/);
    const saved = await runtime.store.state.get(draft.key); assert.equal(Boolean(saved.metadata.pending_user_turn), shutdown); assert.equal(Boolean(saved.metadata.runtime_checkpoint), shutdown);
    assert.equal(Boolean(saved.metadata.pending_user_followups), shutdown);
    if (!shutdown) assert.equal(saved.messages.find(row => row.role === 'tool')?.content, 'synthetic output');
    assert.equal(requests, 2);
    const resume = runtime.bus.admission.pauseIfIdle(() => false); resume();
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));
test('stop retains activity until a cancellation-suppressing model settles before releasing the next draft', async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, release!: () => void; const reached = new Promise<void>(resolve => { entered = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
  const runtime = await create(directory, agent, builtin, { chatStream: async () => { entered(); await blocked; return frame('late answer must not commit'); } });
  try {
    const pending = runtime.loop.processDirect('request'); await reached;
    let stopped = false; const stopping = runtime.loop.stopSession('cli:direct').then(() => { stopped = true; }); await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false); assert.throws(() => runtime.bus.admission.pauseIfIdle(() => false), RuntimeBusyError);
    await assert.rejects(runtime.loop.restoreSession('cli:direct'), /control is active/);
    release(); await stopping; await assert.rejects(pending, /stopped/);
    assert.deepEqual((await runtime.store.state.get('cli:direct')).messages.map(row => row.content), ['request']);
    const resume = runtime.bus.admission.pauseIfIdle(() => false); resume();
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
}));
test('explicit recovery confirmation is single-use and preserves saved tool results and origin', async () => isolated(async (directory, agent, builtin) => {
  let models = 0, executions = 0; const requests: ChatRequest[] = [], tools = registry(); tools.execute = async () => { executions++; return { content: 'unexpected', status: 'ok' }; };
  const runtime = await create(directory, agent, builtin, { chatStream: async request => { models++; requests.push(request); return frame('continued'); } }, tools);
  try {
    const generation = await seedCheckpoint(runtime), session = await runtime.store.state.get('cli:recover'); session.metadata.request_origin = { message_id: 'original', turn_id: 'original-turn' }; await runtime.store.state.prepareInput(session);
    const [candidate] = await runtime.loop.scanRecovery(); assert.equal(candidate.canContinue, true);
    const confirmation = { recoveryId: candidate.recoveryId, expectedGeneration: generation, confirmed: true };
    await assert.rejects(runtime.loop.resumeSession(session.key, { ...confirmation, confirmed: false }), /explicit confirmation/); assert.equal(models, 0);
    const outcomes = await Promise.allSettled([runtime.loop.resumeSession(session.key, confirmation), runtime.loop.resumeSession(session.key, confirmation)]);
    assert.equal(outcomes[0].status, 'fulfilled'); assert.equal(outcomes[1].status, 'rejected'); assert.equal(models, 1); assert.equal(executions, 0);
    assert.match(JSON.stringify(requests[0].messages), /actual saved result/); assert.match(String(requests[0].messages.at(-1)?.content), /Continue the interrupted request/);
    const saved = await runtime.store.state.get(session.key); assert.deepEqual(saved.metadata.request_origin, { message_id: 'original', turn_id: 'original-turn' });
    assert.equal(saved.messages.filter(row => row.content === 'actual saved result').length, 1); assert.equal(saved.messages.at(-1)?.content, 'continued'); assert.doesNotMatch(JSON.stringify(saved.messages), /Continue the interrupted request/);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));
test('recovery tickets reject changed content, stale generations and final-response continuation', async () => isolated(async (directory, agent, builtin) => {
  let models = 0; const runtime = await create(directory, agent, builtin, { chatStream: async () => { models++; return frame('never'); } });
  try {
    const generation = await seedCheckpoint(runtime); let [candidate] = await runtime.loop.scanRecovery();
    await runtime.store.state.updateMetadata(candidate.key, { extra: 'changed' });
    await assert.rejects(runtime.loop.resumeSession(candidate.key, { recoveryId: candidate.recoveryId, expectedGeneration: generation, confirmed: true }), /stale/);
    [candidate] = await runtime.loop.scanRecovery(); await runtime.store.state.reset(candidate.key);
    await assert.rejects(runtime.loop.resumeSession(candidate.key, { recoveryId: candidate.recoveryId, expectedGeneration: generation, confirmed: true }), /replaced/);
    await seedCheckpoint(runtime); const draft = await runtime.store.state.get(candidate.key); (draft.metadata.runtime_checkpoint as ConfigObject).phase = 'final_response'; await runtime.store.state.prepareInput(draft);
    [candidate] = await runtime.loop.scanRecovery(); assert.equal(candidate.canContinue, false); await assert.rejects(runtime.loop.resumeSession(candidate.key, { recoveryId: candidate.recoveryId, expectedGeneration: draft.generation, confirmed: true }), /cannot continue/); assert.equal(models, 0);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));
test('new input cancels recovery and waits for an uncooperative request before reading its draft', async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, release!: () => void, cancelled!: () => void, count = 0; const reached = new Promise<void>(resolve => { entered = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
  const cancellation = new Promise<void>(resolve => { cancelled = resolve; });
  const runtime = await create(directory, agent, builtin, { chatStream: async (request, _callbacks, signal) => { if (++count === 1) { signal!.addEventListener('abort', cancelled, { once: true }); entered(); await blocked; return frame('late recovery'); } assert.match(JSON.stringify(request.messages), /actual saved result/); return frame('fresh answer'); } });
  try {
    const generation = await seedCheckpoint(runtime), [candidate] = await runtime.loop.scanRecovery();
    const recovery = runtime.loop.resumeSession(candidate.key, { recoveryId: candidate.recoveryId, expectedGeneration: generation, confirmed: true }); await reached;
    const fresh = runtime.loop.processDirect('fresh input', { sessionKey: candidate.key }); await cancellation; assert.equal(count, 1);
    release(); await assert.rejects(recovery, /superseded/); assert.equal((await fresh)?.content, 'fresh answer');
    const saved = await runtime.store.state.get(candidate.key); assert.doesNotMatch(JSON.stringify(saved.messages), /late recovery/); assert.equal(saved.messages.filter(row => row.content === 'actual saved result').length, 1);
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
}));

test('shutdown drains an accepted checkpoint blocked by a real SQLite writer before releasing activity', { timeout: 6000 }, async () => isolated(async (directory, agent, builtin) => {
  let lock!: () => Promise<void>, entered!: () => void, executions = 0; const reached = new Promise<void>(resolve => { entered = resolve; });
  const tools = registry(); tools.execute = async () => { executions++; return { content: 'never', status: 'ok' }; };
  const runtime = await create(directory, agent, builtin, { chatStream: async () => { await lock(); return frame(null, [toolCall]); } }, tools);
  const locker = await new Promise<sqlite3.Database>((resolve, reject) => { const db = new sqlite3.Database(join(runtime.store.location.sessionsDirectory, 'sessions.sqlite3'), error => error ? reject(error) : resolve(db)); });
  const native = (sql: string) => new Promise<void>((resolve, reject) => locker.exec(sql, error => error ? reject(error) : resolve()));
  let locked = false; lock = async () => { await native('BEGIN IMMEDIATE'); locked = true; };
  const checkpoint = runtime.store.state.checkpointView.bind(runtime.store.state);
  runtime.store.state.checkpointView = (draft, payload, signal) => { const accepted = checkpoint(draft, payload, signal); if (payload.phase === 'awaiting_tools') entered(); return accepted; };
  try {
    const task = runtime.loop.processDirect('accepted input'); const rejection = assert.rejects(task, /shutdown/); await reached;
    let closed = false; const closing = runtime.loop.close().then(() => { closed = true; });
    await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false); assert.throws(() => runtime.bus.admission.pauseIfIdle(() => false), RuntimeBusyError);
    await native('COMMIT'); locked = false; await rejection; await closing; assert.equal(executions, 0);
    const saved = await runtime.store.state.get('cli:direct'); assert.equal((saved.metadata.runtime_checkpoint as ConfigObject).phase, 'tools_completed'); assert.equal(((saved.metadata.runtime_checkpoint as ConfigObject).completed_tool_results as ConfigObject[])[0]._recovery_interrupted, true); assert.equal(saved.metadata.pending_user_turn, true);
    await runtime.store.close(); const reopened = await openSessionStore({ workspace: agent, sessionsRoot: join(directory, 'node-sessions') });
    try { const persisted = await reopened.state.get(saved.key); assert.deepEqual(persisted.metadata.runtime_checkpoint, saved.metadata.runtime_checkpoint); assert.equal(persisted.messages[0].content, 'accepted input'); } finally { await reopened.close(); }
    const resume = runtime.bus.admission.pauseIfIdle(() => false); resume();
  } finally { if (locked) await native('ROLLBACK'); await new Promise<void>((resolve, reject) => locker.close(error => error ? reject(error) : resolve())); await runtime.loop.close(); await runtime.store.close(); }
}));
test('bus intake owns dequeue through ordered execution and outbound enqueue without blocking other keys', async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, release!: () => void; const reached = new Promise<void>(resolve => { entered = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
  const seen: string[] = [], errors: unknown[] = [], runtime = await create(directory, agent, builtin, { chatStream: async request => { const content = String(request.messages.at(-1)?.content); seen.push(content); if (content === 'first') { entered(); await blocked; } return frame(`answer:${content}`); } });
  const intake = new AbortController();
  try {
    await runtime.bus.publishInbound(new InboundMessage({ channel: 'cli', chatId: 'a', senderId: 'user', content: 'first' }));
    const running = runtime.loop.run({ signal: intake.signal, onTurnError: error => { errors.push(error); } });
    assert.throws(() => runtime.bus.admission.pauseIfIdle(() => false), RuntimeBusyError); await reached;
    await assert.rejects(runtime.loop.run(), /already running/);
    for (const [chatId, content] of [['a', 'second'], ['b', 'other']]) await runtime.bus.publishInbound(new InboundMessage({ channel: 'cli', chatId, senderId: 'user', content }));
    let other;
    do { other = await runtime.bus.consumeOutbound(); } while (other.content !== 'answer:other');
    assert.deepEqual(seen, ['first', 'other']); intake.abort(); release(); await running;
    assert.deepEqual(seen, ['first', 'other', 'second']); assert.deepEqual(errors, []);
    assert.deepEqual((await runtime.store.state.get('cli:a')).messages.filter(row => row.role === 'user').map(row => row.content), ['first', 'second']);
    await runtime.bus.drain(); while (runtime.bus.outboundSize) await runtime.bus.consumeOutbound();
    const resume = runtime.bus.admission.pauseIfIdle(() => false); resume();
  } finally { intake.abort(); release(); await runtime.loop.close(); await runtime.store.close(); }
}));
test('closing the loop wakes an empty bus intake and waits for accepted cancellation', async () => isolated(async (directory, agent, builtin) => {
  const runtime = await create(directory, agent, builtin, { chatStream: async () => frame('unused') });
  try { const running = runtime.loop.run(); await runtime.loop.close(); await running; assert.equal(runtime.bus.inboundSize, 0); }
  finally { await runtime.loop.close(); await runtime.store.close(); }
}));
test('accepted websocket inputs are journaled while queued and remain recoverable after shutdown', async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void; const reached = new Promise<void>(resolve => { entered = resolve; });
  const runtime = await create(directory, agent, builtin, { chatStream: async (_request, _callbacks, signal) => { entered(); await new Promise<never>((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })); throw new Error('unreachable'); } });
  try {
    const first = runtime.loop.processDirect('first', { channel: 'websocket', sessionKey: 'websocket:journal' }); const firstRejected = assert.rejects(first, /shutdown/); await reached;
    const second = runtime.loop.processDirect('queued', { channel: 'websocket', sessionKey: 'websocket:journal' }); const secondRejected = assert.rejects(second, /shutdown/);
    // Queue the read after the synchronously accepted journal admission microtask.
    await new Promise(resolve => setImmediate(resolve)); const queued = await runtime.store.state.get('websocket:journal');
    assert.equal((queued.metadata.pending_user_followups as ConfigObject[]).length, 1); assert.match(JSON.stringify(queued.metadata.pending_user_followups), /queued/);
    await runtime.loop.close(); await Promise.all([firstRejected, secondRejected]); await runtime.store.close();
    const reopened = await openSessionStore({ workspace: agent, sessionsRoot: join(directory, 'node-sessions') });
    try { const saved = await reopened.state.get(queued.key); assert.match(JSON.stringify(saved.metadata.pending_user_followups), /queued/); assert.equal(saved.messages.filter(row => row.content === 'first').length, 1); assert.equal(saved.messages.filter(row => row.content === 'queued').length, 0); } finally { await reopened.close(); }
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));
test('successful queued websocket inputs acknowledge journal ids only when their input is committed', async () => isolated(async (directory, agent, builtin) => {
  const runtime = await create(directory, agent, builtin, { chatStream: async () => frame('answer') });
  try {
    await Promise.all(['first', 'second'].map(content => runtime.loop.processDirect(content, { channel: 'websocket', sessionKey: 'websocket:journal' })));
    const saved = await runtime.store.state.get('websocket:journal'); assert.equal(saved.metadata.pending_user_followups, undefined); assert.equal(saved.metadata.pending_user_turn, undefined);
    assert.deepEqual(saved.messages.filter(row => row.role === 'user').map(row => row.content), ['first', 'second']);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));
test('busy loop injects a complete ordered input snapshot and commits each journal once', async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, release!: () => void; const reached = new Promise<void>(resolve => { entered = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
  const requests: ChatRequest[] = [], runtime = await create(directory, agent, builtin, { chatStream: async request => { requests.push(structuredClone(request)); if (requests.length === 1) { entered(); await blocked; return frame('first answer'); } return frame('batch answer'); } });
  try {
    const first = runtime.loop.processDirect('first', { channel: 'websocket', sessionKey: 'websocket:inbox' }); await reached;
    const followups = ['second', 'third'].map(content => runtime.loop.processDirect(content, { channel: 'websocket', sessionKey: 'websocket:inbox', allowInjection: true }));
    await new Promise(resolve => setImmediate(resolve)); release(); assert.equal((await first)?.content, 'batch answer'); assert.deepEqual(await Promise.all(followups), [null, null]);
    assert.equal(requests.length, 2); assert.match(String(requests[1].messages.at(-1)?.content), /second\n\nthird/);
    const saved = await runtime.store.state.get('websocket:inbox'); assert.deepEqual(saved.messages.filter(row => row.role === 'user').map(row => row.content), ['first', 'second', 'third']);
    assert.equal(saved.metadata.pending_user_followups, undefined); assert.equal(saved.messages.filter(row => row.content === 'first answer').length, 1);
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
}));
test('concurrent accepted follow-up replay has one owner, one tool effect and one durable input after reopen', async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const effect = join(directory, 'tool-effects'), requests: ChatRequest[] = [];
  const model: AgentModel = { chatStream: async request => {
    requests.push(structuredClone(request));
    if (requests.length === 1) { entered(); await blocked; return frame('first answer'); }
    if (requests.length === 2) return frame(null, [toolCall]);
    return frame('completed');
  } };
  const tools = registry();
  tools.execute = async () => { await appendFile(effect, 'tool executed\n'); return { content: 'observed effect', status: 'ok' }; };
  const key = 'websocket:exactly-once', id = 'fixture:follow-up';
  let runtime = await create(directory, agent, builtin, model, tools);
  const initialGeneration = (await runtime.store.state.get(key)).generation;
  const input = new InboundMessage({ channel: 'websocket', chatId: 'exactly-once', senderId: 'synthetic',
    content: 'declared follow-up', sessionGeneration: initialGeneration, metadata: { _recovery_followup_id: id } });
  try {
    const first = runtime.loop.processDirect('first', { channel: 'websocket', sessionKey: key });
    await reached;
    assert.equal(await runtime.store.state.queueFollowup(key, input), id);
    const owner = runtime.loop.processMessage(input, { allowInjection: true });
    const duplicate = runtime.loop.processMessage(input, { allowInjection: true });
    await new Promise(resolve => setImmediate(resolve));
    release();
    assert.equal((await first)?.content, 'completed');
    assert.deepEqual(await Promise.all([owner, duplicate]), [null, null]);
    assert.equal(await runtime.loop.processMessage(input), null);
    assert.equal(requests.length, 3);
    assert.equal(await readFile(effect, 'utf8'), 'tool executed\n');
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
  runtime = await create(directory, agent, builtin, model, tools);
  try {
    assert.equal(await runtime.loop.processMessage(input), null);
    const session = await runtime.store.state.read(key);
    assert.equal(session?.generation, initialGeneration);
    assert.equal(session?.metadata.pending_user_followups, undefined);
    const copies = session?.messages.filter(row => row.role === 'user' && row.content === 'declared follow-up');
    assert.equal(copies?.length, 1);
    assert.deepEqual(copies?.[0]._followup_receipt, { id, generation: initialGeneration });
    assert.equal(requests.length, 3);
    assert.equal(await readFile(effect, 'utf8'), 'tool executed\n');
    assert.equal((await runtime.loop.processDirect('distinct next input', { channel: 'websocket', sessionKey: key }))?.content, 'completed');
    assert.match(JSON.stringify(requests[3].messages), /declared follow-up/);
    assert.doesNotMatch(JSON.stringify(requests[3].messages), /_followup_receipt|fixture:follow-up/);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));
test('a pending follow-up still has one owner when replayed after a process dies', { timeout: 10_000 }, async () => isolated(async (directory, agent, builtin) => {
  const requests: ChatRequest[] = [], model: AgentModel = { chatStream: async request => {
    requests.push(structuredClone(request)); return frame('recovered answer');
  } };
  const key = 'websocket:follow-up-reopen', id = 'fixture:queued-before-close';
  const child = spawn(process.execPath, [fileURLToPath(new URL('./session-crash-child.ts', import.meta.url)), agent, join(directory, 'node-sessions'), 'followup', id]);
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
  const [, signal] = await once(child, 'close');
  assert.equal(signal, 'SIGKILL', stderr);
  const accepted = JSON.parse(stdout);
  assert.equal(accepted.id, id);
  const runtime = await create(directory, agent, builtin, model);
  const input = new InboundMessage({ channel: 'websocket', chatId: 'follow-up-reopen', senderId: 'synthetic',
    content: 'durable queued input', sessionGeneration: accepted.generation, metadata: { _recovery_followup_id: id } });
  try {
    assert.match(JSON.stringify((await runtime.store.state.get(key)).metadata.pending_user_followups), /durable queued input/);
    await assert.rejects(runtime.loop.processMessage(new InboundMessage({ ...input, content: 'different contents' })), /identity already belongs/);
    const outcomes = await Promise.all([runtime.loop.processMessage(input), runtime.loop.processMessage(input)]);
    assert.deepEqual(outcomes.map(result => result?.content ?? null), ['recovered answer', null]);
    assert.equal(requests.length, 1);
    const session = await runtime.store.state.get(key);
    assert.equal(session.metadata.pending_user_followups, undefined);
    assert.deepEqual(session.messages.map(row => row.content), ['durable queued input', 'recovered answer']);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));
test('closing the loop retains a cancelled model until its actual settlement', async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, aborted!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const cancelled = new Promise<void>(resolve => { aborted = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const runtime = await create(directory, agent, builtin, { chatStream: async (_request, _callbacks, signal) => {
    signal!.addEventListener('abort', aborted, { once: true });
    entered(); await blocked; return frame('late result');
  } });
  try {
    const turn = runtime.loop.processDirect('retain accepted input');
    await reached;
    const cancelledTurn = assert.rejects(turn, { name: 'AbortError' });
    let closed = false;
    const closing = runtime.loop.close().then(() => { closed = true; });
    await cancelled;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
    assert.throws(() => runtime.bus.admission.pauseIfIdle(() => false), RuntimeBusyError);
    release();
    await cancelledTurn; await closing;
    const saved = await runtime.store.state.get('cli:direct');
    assert.deepEqual(saved.messages.map(row => row.content), ['retain accepted input']);
    assert.equal(saved.metadata.pending_user_turn, true);
    const resume = runtime.bus.admission.pauseIfIdle(() => false); resume();
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
}));
test('a non-injectable command is a FIFO barrier for later ordinary inputs', async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, release!: () => void; const reached = new Promise<void>(resolve => { entered = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
  const seen: string[] = [], runtime = await create(directory, agent, builtin, { chatStream: async request => { const content = String(request.messages.at(-1)?.content); seen.push(content); if (seen.length === 1) { entered(); await blocked; } return frame('answer'); } });
  try {
    const first = runtime.loop.processDirect('first'); await reached;
    const command = runtime.loop.processDirect('/synthetic', { allowInjection: true }), later = runtime.loop.processDirect('later', { allowInjection: true });
    release(); await Promise.all([first, command, later]); assert.deepEqual(seen, ['first', '/synthetic', 'later']);
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
}));

test('failed inbox conversion leaves the entire snapshot available to later ordered execution', async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, release!: () => void, fail = true; const reached = new Promise<void>(resolve => { entered = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
  const requests: ChatRequest[] = [], runtime = await create(directory, agent, builtin, { chatStream: async request => { requests.push(structuredClone(request)); if (requests.length === 1) { entered(); await blocked; } return frame('answer'); } }, registry(), { runtimeContext: async message => { if (message.content === 'third' && fail) { fail = false; throw new Error('synthetic conversion failure'); } return []; } });
  try {
    const first = runtime.loop.processDirect('first', { channel: 'websocket' }); await reached;
    const followups = ['second', 'third'].map(content => runtime.loop.processDirect(content, { channel: 'websocket', allowInjection: true }));
    await new Promise(resolve => setImmediate(resolve)); release(); await first; await Promise.all(followups);
    const saved = await runtime.store.state.get('cli:direct'); assert.deepEqual(saved.messages.filter(row => row.role === 'user').map(row => row.content), ['first', 'second', 'third']); assert.equal(saved.metadata.pending_user_followups, undefined);
    assert.equal(requests.length, 2); assert.match(String(requests[1].messages.at(-1)?.content), /second\n\nthird/);
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
}));
test('bus /stop bypasses the session queue, drains active work and emits the structured receipt', async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, calls = 0; const reached = new Promise<void>(resolve => { entered = resolve; });
  const runtime = await create(directory, agent, builtin, { chatStream: async (_request, _callbacks, signal) => { calls++; entered(); await new Promise<never>((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })); throw new Error('unreachable'); } });
  const intake = new AbortController(), errors: unknown[] = [], running = runtime.loop.run({ signal: intake.signal, onTurnError: error => { errors.push(error); } });
  try {
    await runtime.bus.publishInbound(new InboundMessage({ channel: 'websocket', chatId: 'stop', senderId: 'user', content: 'first' })); await reached;
    await runtime.bus.publishInbound(new InboundMessage({ channel: 'websocket', chatId: 'stop', senderId: 'user', content: 'queued' }));
    await runtime.bus.publishInbound(new InboundMessage({ channel: 'websocket', chatId: 'stop', senderId: 'user', content: '/stop', metadata: { locale: 'zh-CN' } }));
    let reply; do { reply = await runtime.bus.consumeOutbound(); } while (reply.event?.kind !== 'command_result');
    assert.deepEqual(reply.event, { kind: 'command_result', command: '/stop', parts: [{ key: 'stop.done', values: {} }], outcome: 'stopped' }); assert.equal(reply.content, ''); assert.equal(reply.metadata.locale, 'zh-CN');
    assert.equal(calls, 1); assert.equal(errors.length, 2); const saved = await runtime.store.state.get('websocket:stop'); assert.equal(saved.metadata.pending_user_followups, undefined); assert.equal(saved.metadata.pending_user_turn, undefined);
    const idle = await runtime.loop.processDirect('/stop', { sessionKey: 'websocket:stop' }); assert.equal(idle?.event?.kind, 'command_result'); assert.equal(calls, 1);
  } finally { intake.abort(); await running; await runtime.loop.close(); await runtime.store.close(); }
}));
test('recovery scan includes a journal-only accepted input before its first turn starts', async () => isolated(async (directory, agent, builtin) => {
  let calls = 0; const runtime = await create(directory, agent, builtin, { chatStream: async () => { calls++; return frame('never'); } });
  try {
    await runtime.store.state.queueFollowup('websocket:only-queued', new InboundMessage({ channel: 'websocket', chatId: 'only-queued', senderId: 'user', content: 'accepted but not started' }));
    const [candidate] = await runtime.loop.scanRecovery('websocket:'); assert.equal(candidate.key, 'websocket:only-queued'); assert.equal(candidate.pendingFollowups, 1); assert.equal(candidate.pendingInput, false); assert.equal(candidate.canContinue, false); assert.equal(candidate.requiresConfirmation, true); assert.equal(calls, 0);
    await runtime.loop.stopSession(candidate.key); assert.deepEqual(await runtime.loop.scanRecovery('websocket:'), []);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));

test('an immediate stop drains accepted journal admissions before acknowledging their ids', async () => isolated(async (directory, agent, builtin) => {
  let calls = 0; const runtime = await create(directory, agent, builtin, { chatStream: async () => { calls++; return frame('never'); } });
  try {
    const inputs = ['first', 'second'].map(content => runtime.loop.processDirect(content, { channel: 'websocket', sessionKey: 'websocket:immediate' }));
    const stopped = runtime.loop.processDirect('/stop', { channel: 'websocket', sessionKey: 'websocket:immediate' });
    const outcomes = await Promise.allSettled(inputs); assert.ok(outcomes.every(item => item.status === 'rejected')); await stopped;
    const saved = await runtime.store.state.get('websocket:immediate'); assert.equal(saved.metadata.pending_user_followups, undefined); assert.deepEqual(saved.messages, []); assert.equal(calls, 0);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));

for (const reason of ['pre-cancelled', 'old-generation', 'failed-journal'] as const) test(`rejected input cannot cancel confirmed recovery: ${reason}`, async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, release!: () => void, modelSignal!: AbortSignal; const reached = new Promise<void>(resolve => { entered = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
  const runtime = await create(directory, agent, builtin, { chatStream: async (_request, _callbacks, signal) => { modelSignal = signal!; entered(); await blocked; return frame('late'); } });
  const external = new AbortController();
  try {
    const generation = await seedCheckpoint(runtime), [candidate] = await runtime.loop.scanRecovery();
    if (reason === 'failed-journal') {
      const driver = await SqliteDriver.open(join(runtime.store.location.sessionsDirectory, 'sessions.sqlite3'));
      try { await driver.write(transaction => transaction.exec("CREATE TRIGGER reject_synthetic_journal BEFORE INSERT ON pending_inputs WHEN NEW.record LIKE '%rejected-journal%' BEGIN SELECT RAISE(ABORT, 'synthetic journal rejected'); END")); } finally { await driver.close(); }
    }
    const recovery = runtime.loop.resumeSession(candidate.key, { recoveryId: candidate.recoveryId, expectedGeneration: generation, confirmed: true, signal: external.signal }); await reached;
    const preCancelled = new AbortController(); preCancelled.abort(new DOMException('pre-cancelled input', 'AbortError'));
    const input = runtime.loop.processMessage(new InboundMessage({ channel: reason === 'failed-journal' ? 'websocket' : 'cli', chatId: 'recover', senderId: 'user', sessionKeyOverride: candidate.key, sessionGeneration: reason === 'old-generation' ? 'obsolete-generation' : generation, content: reason === 'failed-journal' ? 'rejected-journal' : 'rejected input' }), { signal: reason === 'pre-cancelled' ? preCancelled.signal : undefined });
    const observed = input.then(value => ({ value }), error => ({ error }));
    await new Promise(resolve => setImmediate(resolve)); await runtime.store.state.readHeader(candidate.key); assert.equal(modelSignal.aborted, false);
    external.abort(new DOMException('preserve original recovery', 'AbortError')); release(); await assert.rejects(recovery, /preserve original recovery/);
    const outcome = await observed; if (reason === 'old-generation') assert.deepEqual(outcome, { value: null }); else assert.ok('error' in outcome);
    const saved = await runtime.store.state.get(candidate.key); assert.equal(saved.metadata.pending_user_turn, true); assert.equal(saved.messages.filter(row => row.content === 'actual saved result').length, 1); assert.doesNotMatch(JSON.stringify(saved.messages), /rejected input|rejected-journal/);
    const remaining = await runtime.loop.scanRecovery(); assert.equal(remaining.length, 1); assert.equal(remaining[0].canContinue, true);
  } finally { external.abort(); release(); await runtime.loop.close(); await runtime.store.close(); }
}));
test('old-generation stop cannot acknowledge a new journal accepted while the old model drains', async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, cancelled!: () => void, release!: () => void; const reached = new Promise<void>(resolve => { entered = resolve; }), cancellation = new Promise<void>(resolve => { cancelled = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
  const runtime = await create(directory, agent, builtin, { chatStream: async (_request, _callbacks, signal) => { signal!.addEventListener('abort', cancelled, { once: true }); entered(); await blocked; return frame('obsolete'); } });
  try {
    const turn = runtime.loop.processDirect('old input', { channel: 'websocket', sessionKey: 'websocket:generations' }); const rejected = assert.rejects(turn, /stopped/); await reached;
    const old = await runtime.store.state.get('websocket:generations'), stopping = runtime.loop.stopSession(old.key, { expectedGeneration: old.generation }); await cancellation;
    await runtime.store.state.reset(old.key); const fresh = await runtime.store.state.get(old.key);
    const id = await runtime.store.state.queueFollowup(fresh.key, new InboundMessage({ channel: 'websocket', chatId: 'generations', senderId: 'user', content: 'new generation journal', sessionGeneration: fresh.generation }));
    assert.ok(id); release(); await rejected; await stopping;
    const saved = await runtime.store.state.get(fresh.key); assert.equal(saved.generation, fresh.generation); assert.match(JSON.stringify(saved.metadata.pending_user_followups), /new generation journal/); assert.deepEqual(saved.messages, []);
    await assert.rejects(runtime.store.state.acknowledgeFollowups(fresh.key, [id!], undefined, old.generation), /replaced session/);
    assert.match(JSON.stringify((await runtime.store.state.get(fresh.key)).metadata.pending_user_followups), /new generation journal/);
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
}));
test('stop acknowledgement rechecks its original generation inside the owner transaction', async () => isolated(async (directory, agent, builtin) => {
  const runtime = await create(directory, agent, builtin, { chatStream: async () => frame('unused') });
  try {
    const old = await runtime.store.state.get('websocket:ack-race'), id = await runtime.store.state.queueFollowup(old.key, new InboundMessage({ channel: 'websocket', chatId: 'ack-race', senderId: 'user', content: 'old journal' }));
    const acknowledge = runtime.store.state.acknowledgeFollowups.bind(runtime.store.state); let replacement = '';
    runtime.store.state.acknowledgeFollowups = async (key, ids, signal, generation) => {
      await runtime.store.state.reset(key); const fresh = await runtime.store.state.get(key); replacement = fresh.generation;
      await runtime.store.state.queueFollowup(key, new InboundMessage({ channel: 'websocket', chatId: 'ack-race', senderId: 'user', content: 'replacement journal', sessionGeneration: fresh.generation, metadata: { _recovery_followup_id: id! } }));
      await acknowledge(key, ids, signal, generation);
    };
    await runtime.loop.stopSession(old.key); const saved = await runtime.store.state.get(old.key); assert.equal(saved.generation, replacement); assert.match(JSON.stringify(saved.metadata.pending_user_followups), /replacement journal/);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));
test('a malformed correction followed by a valid tool turn persists once and replays without repair text', async () => isolated(async (directory, agent, builtin) => {
  const requests: ChatRequest[] = [], responses = [frame('bad', [{ ...toolCall, name: '' }]), frame('working', [toolCall]), frame('done'), frame('next answer')]; responses[0].finish_reason = 'tool_calls';
  let index = 0, executions = 0; const model: AgentModel = { chatStream: async request => { requests.push(structuredClone(request)); return responses[index++]; } }, tools = registry(); tools.execute = async () => { executions++; return { content: 'actual corrected result', status: 'ok' }; };
  let runtime = await create(directory, agent, builtin, model, tools);
  try { assert.equal((await runtime.loop.processDirect('original'))?.content, 'done'); } finally { await runtime.loop.close(); await runtime.store.close(); }
  runtime = await create(directory, agent, builtin, model, tools);
  try {
    await runtime.loop.processDirect('next'); assert.equal(executions, 1);
    for (const request of [requests[2], requests[3]]) { assert.equal(request.messages.filter(row => row.role === 'assistant' && row.tool_calls).length, 1); assert.equal(request.messages.filter(row => row.role === 'tool' && row.content === 'actual corrected result').length, 1); assert.doesNotMatch(JSON.stringify(request.messages), /every tool call was malformed/); }
    const saved = await runtime.store.state.get('cli:direct'); assert.equal(saved.messages.filter(row => row.role === 'assistant' && row.tool_calls).length, 1); assert.equal(saved.messages.filter(row => row.role === 'tool').length, 1); assert.doesNotMatch(JSON.stringify(saved.messages), /every tool call was malformed/); assert.equal(saved.metadata.runtime_checkpoint, undefined);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));
test('same-tick drain close owns the claimed input through a blocked model and final outbound enqueue', { timeout: 6000 }, async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, release!: () => void, closed = false; const reached = new Promise<void>(resolve => { entered = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
  const runtime = await create(directory, agent, builtin, { chatStream: async () => { entered(); await blocked; return frame('accepted answer'); } });
  try {
    await runtime.bus.publishInbound(new InboundMessage({ channel: 'websocket', chatId: 'handoff', senderId: 'user', content: 'accepted input' }));
    const running = runtime.loop.run(), closing = runtime.loop.close({ cancel: false }).then(() => { closed = true; });
    await reached; assert.equal(closed, false); assert.throws(() => runtime.bus.admission.pauseIfIdle(() => false), RuntimeBusyError);
    release(); await closing; await running;
    let reply; do { reply = await runtime.bus.consumeOutbound(); } while (reply.content !== 'accepted answer');
    const saved = await runtime.store.state.get('websocket:handoff'); assert.deepEqual(saved.messages.map(row => row.content), ['accepted input', 'accepted answer']); assert.equal(runtime.bus.inboundSize, 0);
    const resume = runtime.bus.admission.pauseIfIdle(() => false); resume();
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
}));
test('same-tick close waits for claimed input error cleanup and releases admission exactly once', { timeout: 6000 }, async () => isolated(async (directory, agent, builtin) => {
  let entered!: () => void, release!: () => void, closed = false, calls = 0; const reached = new Promise<void>(resolve => { entered = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
  const runtime = await create(directory, agent, builtin, { chatStream: async () => { calls++; throw new DOMException('synthetic model failure', 'AbortError'); } });
  try {
    await runtime.bus.publishInbound(new InboundMessage({ channel: 'websocket', chatId: 'handoff-error', senderId: 'user', content: 'accepted input' }));
    const running = runtime.loop.run({ onTurnError: async () => { entered(); await blocked; } }), closing = runtime.loop.close({ cancel: false }).then(() => { closed = true; });
    await reached; assert.equal(calls, 1); assert.equal(closed, false); assert.throws(() => runtime.bus.admission.pauseIfIdle(() => false), RuntimeBusyError);
    release(); await closing; await running; assert.equal(runtime.bus.inboundSize, 0);
    const saved = await runtime.store.state.get('websocket:handoff-error'); assert.equal(saved.messages[0].content, 'accepted input'); assert.equal(saved.metadata.pending_user_turn, true);
    const resume = runtime.bus.admission.pauseIfIdle(() => false); resume();
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
}));

test('a subagent result summarizes once using the stored parent workspace and keeps the report out of later prompts', async () => isolated(async (directory, agent, builtin) => {
  const unrelated = join(directory, 'unrelated'), requests: ChatRequest[] = [];
  await mkdir(unrelated);
  await writeFile(join(unrelated, 'AGENTS.md'), 'Unrelated private project instructions');
  const scope = await WorkspaceScope.create(unrelated, 'full');
  const runtime = await create(directory, agent, builtin, { chatStream: async request => {
    requests.push(request);
    return frame(requests.length === 1 ? 'Parent summary' : 'New reply');
  } });
  try {
    const key = 'websocket:scope-test';
    const parent = await runtime.store.state.get(key);
    const report = new InboundMessage({ channel: 'websocket', chatId: 'scope-test', senderId: 'subagent', inputRole: 'system',
      sessionGeneration: parent.generation, requireExistingSession: true, content: 'Synthetic private report' });
    const deliver = () => withWorkspaceScope(scope, () => runtime.loop.processMessage(report, { subagentResultId: 'fixture-result' }));
    assert.equal((await deliver())?.content, 'Parent summary');
    assert.equal(await deliver(), null);
    assert.deepEqual(requests[0].messages.at(-1)?.content, 'Synthetic private report');
    assert.match(String(requests[0].messages[0].content), /synthetic project rules/);
    assert.doesNotMatch(String(requests[0].messages[0].content), /Unrelated private project instructions/);
    assert.equal(requests[0].tools, undefined);
    assert.equal((await runtime.store.state.read(key))?.messages.filter(row => row.injected_event === 'subagent_result').length, 1);
    await runtime.loop.processDirect('New user question', { sessionKey: key });
    assert.equal(requests.length, 2);
    assert.ok(requests[1].messages.some(row => row.content === 'Parent summary'));
    assert.ok(!requests[1].messages.some(row => row.content === 'Synthetic private report'));
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));

test('a durable child report survives two process interruptions and only confirmed recovery reads it', { timeout: 35000 }, async () => isolated(async (directory, agent, builtin) => {
  const sessions = join(directory, 'node-sessions'), key = 'websocket:report-reopen';
  for (const mode of ['subagent', 'subagent-resume']) {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./session-crash-child.ts', import.meta.url)), agent, sessions, mode], { timeout: 12000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [exit, signal] = await once(child, 'close');
    assert.equal(exit, null, stderr);
    assert.equal(signal, 'SIGKILL', stderr);
    const request = JSON.parse(stdout) as ChatRequest;
    assert.equal(request.providerState, undefined);
    assert.equal(request.messages.filter(row => row.content === 'A private child report').length, 1);
    assert.ok(request.messages.some(row => row.role === 'tool' && String(row.content).includes('Synthetic tool result')));
    const opened = await openSessionStore({ workspace: agent, sessionsRoot: sessions });
    try {
      const session = await opened.state.get(key);
      const checkpoint = session.metadata.runtime_checkpoint as ConfigObject;
      assert.equal(checkpoint.phase, 'model_input');
      assert.equal(checkpoint.provider_state_checkpoint_version, 'v1');
      assert.equal(session.providerState, null);
      assert.equal(session.messages.filter(row => row.subagent_task_id === 'synthetic-child').length, mode === 'subagent' ? 0 : 1);
    } finally { await opened.close(); }
  }
  const requests: ChatRequest[] = [], runtime = await create(directory, agent, builtin,
    { chatStream: async request => { requests.push(request); return frame('Synthetic reply'); } });
  try {
    const [candidate] = await runtime.loop.scanRecovery('websocket:');
    assert.equal(candidate.canContinue, true);
    assert.equal(candidate.requiresConfirmation, true);
    const options = { recoveryId: candidate.recoveryId, expectedGeneration: candidate.generation, channel: 'websocket', chatId: 'report-reopen' };
    await assert.rejects(runtime.loop.resumeSession(key, { ...options, confirmed: false }), /explicit confirmation/);
    assert.equal(requests.length, 0);
    assert.equal((await runtime.loop.resumeSession(key, { ...options, confirmed: true }))?.content, 'Synthetic reply');
    assert.equal(requests[0].messages.filter(row => row.content === 'A private child report').length, 1);
    assert.equal(await readFile(join(agent, 'report-tool.txt'), 'utf8'), 'executed\n');
    await runtime.loop.processDirect('A separate turn', { sessionKey: key });
    assert.equal(requests[1].messages.some(row => row.content === 'A private child report'), false);
    const session = await runtime.store.state.get(key);
    assert.equal(session.messages.filter(row => row.subagent_task_id === 'synthetic-child').length, 1);
    assert.equal(session.metadata.runtime_checkpoint, undefined);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));

test('a tool-free child summary leaves an accepted ordinary input for the next turn', async () => isolated(async (directory, agent, builtin) => {
  let start!: () => void, release!: () => void, accept!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const accepted = new Promise<void>(resolve => { accept = resolve; });
  const tools = registry(), requests: ChatRequest[] = [];
  tools.execute = async () => {
    await appendFile(join(directory, 'ordinary-tool.txt'), 'executed\n');
    return { status: 'ok', content: 'Ordinary tool result' };
  };
  const runtime = await create(directory, agent, builtin, { chatStream: async request => {
    requests.push(request);
    if (requests.length === 1) { start(); await released; return frame('Child summary'); }
    return requests.length === 2 ? frame(null, [toolCall]) : frame('Ordinary reply');
  } }, tools);
  try {
    const parent = await runtime.store.state.get('websocket:report-followup');
    const summary = runtime.loop.processMessage(new InboundMessage({ channel: 'websocket', chatId: 'report-followup',
      senderId: 'subagent', inputRole: 'system', content: 'Synthetic child details', sessionGeneration: parent.generation,
      requireExistingSession: true }), { subagentResultId: 'synthetic-child' });
    await started;
    const ordinary = runtime.loop.processDirect('Please run an ordinary tool', {
      channel: 'websocket', chatId: 'report-followup', sessionKey: parent.key, allowInjection: true,
      metadata: { _recovery_followup_id: 'ordinary-after-child' }, onInputAdmitted: accept,
    });
    await accepted;
    const pending = (await runtime.store.state.readHeader(parent.key))?.metadata.pending_user_followups as ConfigObject[];
    assert.deepEqual(pending.map(row => row.content), ['Please run an ordinary tool']);
    release();
    assert.equal((await summary)?.content, 'Child summary');
    assert.equal((await ordinary)?.content, 'Ordinary reply');
    assert.equal(requests[0].tools, undefined);
    assert.ok(requests[1].tools?.length);
    assert.equal(requests[1].messages.some(row => row.content === 'Synthetic child details'), false);
    assert.equal(await readFile(join(directory, 'ordinary-tool.txt'), 'utf8'), 'executed\n');
    const stored = await runtime.store.state.get(parent.key);
    assert.equal(stored.messages.filter(row => row.content === 'Please run an ordinary tool').length, 1);
    assert.equal(stored.metadata.pending_user_followups, undefined);
  } finally { release(); await runtime.loop.close(); await runtime.store.close(); }
}));

test('invalid journal metadata cannot claim or acknowledge another accepted follow-up', async () => isolated(async (directory, agent, builtin) => {
  const requests: ChatRequest[] = [];
  const runtime = await create(directory, agent, builtin, { chatStream: async request => { requests.push(request); return frame('Accepted original'); } });
  const key = 'websocket:strict-followup', chatId = 'strict-followup', id = 'accepted-receipt';
  try {
    const original = await runtime.store.state.get(key);
    await runtime.store.state.queueFollowup(key, new InboundMessage({ channel: 'websocket', chatId,
      senderId: 'user', content: 'Accepted original input', sessionGeneration: original.generation,
      metadata: { _recovery_followup_id: id } }));
    const failures = await Promise.allSettled(['Conflicting copy A', 'Conflicting copy B'].map(content =>
      runtime.loop.processDirect(content, { channel: 'websocket', chatId, sessionKey: key,
        metadata: { _recovery_followup_id: id, invalid: 9_007_199_254_740_992 } })));
    assert.deepEqual(failures.map(result => result.status), ['rejected', 'rejected']);
    assert.equal(requests.length, 0);
    const saved = await runtime.store.state.get(key);
    assert.deepEqual(saved.messages, []);
    const [pending] = pendingFollowups(saved);
    assert.equal(pending.content, 'Accepted original input');
    assert.equal(pending.metadata._recovery_followup_id, id);
    assert.equal((await runtime.loop.processMessage(pending))?.content, 'Accepted original');
    assert.equal(requests.length, 1);
    assert.equal((await runtime.store.state.get(key)).metadata.pending_user_followups, undefined);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));

for (const replace of ['reset', 'delete'] as const) test(`a restored follow-up cannot cross a session ${replace} and recreation`, async () => isolated(async (directory, agent, builtin) => {
  let calls = 0;
  const runtime = await create(directory, agent, builtin, { chatStream: async () => { calls++; return frame('Unexpected model call'); } });
  const key = 'websocket:stale-followup';
  try {
    const old = await runtime.store.state.get(key);
    await runtime.store.state.queueFollowup(key, new InboundMessage({ channel: 'websocket', chatId: 'stale-followup',
      senderId: 'user', content: 'Original queued input', sessionGeneration: old.generation }));
    const [restored] = pendingFollowups(await runtime.store.state.get(key));
    await runtime.store.state[replace](key);
    const current = await runtime.store.state.get(key);
    assert.notEqual(current.generation, old.generation);
    await assert.rejects(runtime.loop.processMessage(restored), /follow-up belongs to a replaced session/);
    assert.equal(restored.sessionGeneration, old.generation);
    const unchanged = await runtime.store.state.get(key);
    assert.equal(unchanged.generation, current.generation);
    assert.deepEqual(unchanged.messages, []);
    assert.equal(unchanged.metadata.pending_user_followups, undefined);
    assert.equal(calls, 0);
  } finally { await runtime.loop.close(); await runtime.store.close(); }
}));

for (const timing of ['before conversion', 'during conversion']) test(`caller cancellation ${timing} prevents a queued follow-up from injecting`, async () => isolated(async (directory, agent, builtin) => {
  const controller = new AbortController(), requests: ChatRequest[] = [], key = 'websocket:cancel-injection';
  let start!: () => void, release!: () => void, accept!: () => void, convert!: () => void, finishConversion!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const blockedModel = new Promise<void>(resolve => { release = resolve; });
  const accepted = new Promise<void>(resolve => { accept = resolve; });
  const converting = new Promise<void>(resolve => { convert = resolve; });
  const blockedConversion = new Promise<void>(resolve => { finishConversion = resolve; });
  const runtime = await create(directory, agent, builtin, { chatStream: async request => {
    requests.push(request);
    if (requests.length === 1) { start(); await blockedModel; }
    return frame('Parent reply');
  } }, registry(), { runtimeContext: async message => {
    if (message.content === 'Cancelled follow-up' && timing === 'during conversion') {
      convert();
      await blockedConversion;
    }
    return [];
  } });
  try {
    const first = runtime.loop.processDirect('Parent user input', { channel: 'websocket', chatId: 'cancel-injection', sessionKey: key });
    await started;
    const second = runtime.loop.processDirect('Cancelled follow-up', {
      channel: 'websocket', chatId: 'cancel-injection', sessionKey: key, signal: controller.signal, allowInjection: true,
      metadata: { _recovery_followup_id: 'cancelled-injection' }, onInputAdmitted: accept,
    });
    const cancelled = assert.rejects(second, { name: 'AbortError' });
    await accepted;
    if (timing === 'during conversion') { release(); await converting; }
    controller.abort();
    finishConversion();
    release();
    await Promise.all([first, cancelled]);
    assert.equal(requests.length, 1);
    const session = await runtime.store.state.get(key);
    assert.deepEqual(session.messages.map(row => row.content), ['Parent user input', 'Parent reply']);
    assert.deepEqual(pendingFollowups(session).map(input => input.content), ['Cancelled follow-up']);
  } finally { controller.abort(); finishConversion(); release(); await runtime.loop.close(); await runtime.store.close(); }
}));
