import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { ContextBuilder } from '../src/agent/context.ts';
import type { AgentModel } from '../src/agent/runner.ts';
import { RuntimeAdmission } from '../src/bus/admission.ts';
import { currentFileExclusions, withFileExclusions } from '../src/execution/files.ts';
import { GatewaySubagents } from '../src/gateway/subagents.ts';
import type { ChatResponse } from '../src/provider/chat.ts';
import { WorkspaceScope } from '../src/security/workspace.ts';
import type { ConfigObject } from '../src/config/decoder.ts';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import type { SubagentOwner, SubagentStatus } from '../src/gateway/subagent-status.ts';
import { openSessionStore, readOwnedSessionGeneration } from '../src/session/open.ts';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';

async function until<T>(read: () => T | undefined | Promise<T | undefined>, reason: string): Promise<T> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(20);
  }
  throw new Error(reason);
}

test('the real subagent tool queues work, injects messages, isolates ownership, and settles private child sessions', { timeout: 35_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-subagent-work-'));
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') };
  const target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') };
  for (const path of [...Object.values(source), target.configRoot]) await mkdir(path);
  const key = 'websocket:subagent-parent';
  const childRequests: ConfigObject[] = [];
  let releaseChild: (() => void) | undefined, releaseFollowup: (() => void) | undefined;
  let releaseParent: (() => void) | undefined, parentReports = 0;
  const provider = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as ConfigObject;
      const messages = body.messages as ConfigObject[], last = messages.at(-1);
      const latest = String(last?.content);
      const privateChild = String(messages[0].content).includes('You are a subagent assigned one task.');
      const child = String(messages[0].content).includes('# Subagent');
      let delta: ConfigObject = { content: 'Parent accepted the delegation' }, finish = 'stop';
      if (privateChild) delta = { content: 'Temporary child answer' };
      else if (latest === 'Create a temporary fixture child') {
        finish = 'tool_calls';
        delta = { tool_calls: [{ index: 0, id: 'temporary_child', type: 'function',
          function: { name: 'subagent', arguments: JSON.stringify({ action: 'create', task: 'Temporary private fixture task' }) } }] };
      } else if (last?.role === 'tool' && last.tool_call_id === 'temporary_child') {
        assert.match(latest, /Temporary child answer/);
        delta = { content: 'Temporary parent received the private child result' };
      } else if (child) {
        childRequests.push(body);
        if (latest === 'Fixture first child') {
          await new Promise<void>(resolve => { releaseChild = resolve; response.once('close', resolve); });
          delta = { content: 'Initial child finding' };
        } else if (latest === 'New child information') {
          assert.ok(messages.some(message => message.content === 'Fixture first child'));
          await new Promise<void>(resolve => { releaseFollowup = resolve; response.once('close', resolve); });
          delta = { content: 'Child answer after receiving the message' };
        }
        else delta = { content: 'Queued child unexpectedly ran' };
      } else if (last?.role === 'tool' && last.tool_call_id === 'second_child_tool') {
        await new Promise<void>(resolve => { releaseParent = resolve; response.once('close', resolve); });
      } else if (last?.role === 'system' && latest.startsWith('[Subagent')) {
        const reports = messages.filter(message => message.role === 'system' && String(message.content).startsWith('[Subagent'));
        parentReports++;
        assert.equal(reports.length, 2);
        assert.ok(reports.some(message => String(message.content).includes('Child answer after receiving the message')));
        assert.ok(messages.some(message => message.content === 'Create fixture subagents'));
        delta = { content: 'Parent summarized the child finding' };
      } else if (latest === 'Create fixture subagents') {
        finish = 'tool_calls';
        delta = { tool_calls: ['first', 'second'].map((word, index) => ({ index, id: word + '_child_tool', type: 'function',
          function: { name: 'subagent', arguments: JSON.stringify({ action: 'create', task: 'Fixture ' + word + ' child', label: word + ' child' }) } })) };
      }
      if (response.destroyed) return;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\ndata: [DONE]\n\n');
    } catch { response.destroy(); }
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert.ok(address && typeof address !== 'string');
  const providerBase = 'http://127.0.0.1:' + address.port + '/v1', apiKey = 'SYNTH_SUBAGENT';
  await writeFile(join(target.configRoot, 'config.json'), JSON.stringify({
    agents: { defaults: { workspace: target.workspaceRoot, provider: 'openai', model: 'synthetic-model', maxConcurrentSubagents: 1 } },
    providers: { openai: { apiBase: providerBase, apiKey } },
  }));
  const launch = () => startIsolatedDevelopmentGateway({ enabled: true, subagentFixture: true, source, target,
    providerBase, apiKey, secret: 'synthetic', version: '0.4.2', model: 'synthetic-model' });
  let runtime: Awaited<ReturnType<typeof launch>> | undefined;
  let bridge: Awaited<ReturnType<typeof startInternalWebUIBridge>> | undefined;
  let socket: WebSocket | undefined;
  const frames: ConfigObject[] = [];
  try {
    runtime = await launch();
    bridge = await startInternalWebUIBridge(runtime);
    const boot = await fetch(bridge.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } }).then(r => r.json());
    socket = new WebSocket(boot.ws_url + '?token=' + encodeURIComponent(boot.token));
    socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
    await once(socket, 'open');
    const chat = key.slice(10);
    socket.send(JSON.stringify({ type: 'attach', chat_id: chat }));
    socket.send(JSON.stringify({ type: 'message', content: 'Create fixture subagents', chat_id: chat, webui: true, turn_id: 'subagent-origin' }));
    await until(() => releaseChild, 'first child not admitted');
    const generation = await readOwnedSessionGeneration(target.workspaceRoot, target.stateRoot, key, async () => {});
    assert.ok(generation);
    const owner: SubagentOwner = { key, generation, durable: true, logContent: true, turnId: 'subagent-origin' };
    let manager = runtime.internal.subagents!;
    const tasks = await until(async () => { const value = await manager.list(owner); return value.length === 2 ? value : undefined; }, 'child tasks not created');
    const running = tasks.find(row => row.label === 'first child')!, queued = tasks.find(row => row.label === 'second child')!;
    assert.equal(running.state, 'running');
    assert.equal(queued.state, 'queued');
    assert.equal(running.origin_turn_id, 'subagent-origin');
    assert.equal(childRequests.length, 1);
    assert.equal((childRequests[0].tools as ConfigObject[] | undefined)?.some(tool => (tool.function as ConfigObject).name === 'subagent') ?? false, false);
    await assert.rejects(manager.check({ ...owner, key: 'websocket:other' }, running.task_id), /task unavailable/);
    await assert.rejects(manager.cancel({ ...owner, generation: 'other' }, running.task_id), /task unavailable/);
    const receipt = await manager.send(owner, running.task_id, 'New child information');
    assert.equal(receipt.status, 'accepted');
    const auth = { Authorization: 'Bearer ' + boot.api_token };
    const taskEndpoint = runtime.gateway.url + '/api/sessions/' + encodeURIComponent(owner.key) + '/subagents';
    const denied = await fetch(taskEndpoint);
    assert.equal(denied.status, 401);
    const visible = await fetch(taskEndpoint + '?scope=window', { headers: auth });
    assert.equal(visible.status, 200);
    assert.equal(visible.headers.get('cache-control'), 'no-store');
    assert.equal((await visible.json()).tasks.length, 2);
    const malformed = await fetch(taskEndpoint + '?scope=unknown', { headers: auth });
    assert.equal(malformed.status, 400);
    const thread = await fetch(taskEndpoint + '/' + running.task_id + '/webui-thread', { headers: auth });
    assert.equal(thread.status, 200);
    assert.match(JSON.stringify(await thread.json()), /Fixture first child/);
    const wrongOwner = await fetch(runtime.gateway.url + '/api/sessions/websocket%3Aother/subagents/' + running.task_id + '/webui-thread', { headers: auth });
    assert.equal(wrongOwner.status, 404);
    socket.send(JSON.stringify({ type: 'webui_request', request_id: 'cancel-queued-child', action: 'subagent.cancel',
      payload: { session_key: owner.key, task_id: queued.task_id } }));
    const response = await until(() => frames.find(frame => frame.request_id === 'cancel-queued-child'), 'no cancellation receipt');
    assert.equal(response.ok, true);
    const stopped = response.result as SubagentStatus;
    assert.equal(stopped.state, 'cancelled');
    assert.equal((await manager.cancel(owner, queued.task_id)).state, 'cancelled');
    releaseChild?.();
    const releaseInjected = await until(() => releaseFollowup, 'child follow-up was not sent to the model');
    const checkpoint = await fetch(taskEndpoint + '/' + running.task_id + '/webui-thread', { headers: auth });
    const injectedThread = JSON.stringify(await checkpoint.json());
    assert.match(injectedThread, /Fixture first child/);
    assert.match(injectedThread, /New child information/);
    assert.equal((await manager.check(owner, running.task_id)).receipts[String(receipt.message_id)], 'delivered');
    releaseInjected();
    const done = await until<SubagentStatus>(async () => {
      const status = await manager.check(owner, running.task_id);
      return status.state === 'done' ? status : undefined;
    }, 'child did not complete');
    assert.equal(done.receipts[String(receipt.message_id)], 'delivered');
    assert.match(String(done.result), /after receiving the message/);
    const completed = await fetch(taskEndpoint + '/' + running.task_id + '/webui-thread', { headers: auth });
    const completedThread = JSON.stringify(await completed.json());
    assert.match(completedThread, /Fixture first child/);
    assert.match(completedThread, /after receiving the message/);
    const missed = await fetch(taskEndpoint + '?scope=window', { headers: auth });
    assert.deepEqual((await missed.json()).tasks, []);
    const tracked = await fetch(taskEndpoint + '?scope=window&track=' + running.task_id, { headers: auth });
    assert.equal((await tracked.json()).tasks[0].task_id, running.task_id);

    assert.equal(childRequests.length, 2);
    const resumeParent = await until(() => releaseParent, 'parent model did not hold its active turn');
    resumeParent();
    await until(() => frames.find(frame => frame.event === 'stream_end' && frame.turn_id === 'subagent-origin' &&
      String(frame.text).includes('Parent summarized the child finding')), 'active parent did not summarize the admitted result');
    await until(() => frames.find(frame => frame.event === 'turn_end' && frame.turn_id === 'subagent-origin'), 'parent summary did not settle');
    assert.equal(parentReports, 1);
    const parentThread = await fetch(runtime.gateway.url + '/api/sessions/' + encodeURIComponent(key) + '/webui-thread', { headers: auth });
    const displayedParent = JSON.stringify(await parentThread.json());
    assert.match(displayedParent, /Parent summarized the child finding/);
    assert.doesNotMatch(displayedParent, /Child answer after receiving the message|automated task report/);
    assert.ok(frames.some(frame => frame.event === 'subagent_task' && (frame.task as ConfigObject).task_id === running.task_id));
    const unauthorized = await fetch(runtime.gateway.url + '/api/sessions/' + encodeURIComponent('subagent:' + running.task_id) + '/webui-thread', { headers: { Authorization: 'Bearer ' + boot.api_token } });
    assert.equal(unauthorized.status, 404);

    const beforeTemporary = frames.filter(frame => frame.event === 'subagent_task').length;
    socket.send(JSON.stringify({ type: 'new_temporary_chat', request_id: 'private-child-fixture' }));
    const temporary = await until(() => frames.find(frame => frame.request_id === 'private-child-fixture' && frame.temporary === true), 'private chat not created');
    socket.send(JSON.stringify({ type: 'message', content: 'Create a temporary fixture child', chat_id: temporary.chat_id, webui: true, turn_id: 'private-child' }));
    await until(() => frames.find(frame => frame.chat_id === temporary.chat_id &&
      String(frame.text).includes('Temporary parent received the private child result')), 'temporary child was not delivered inline');
    assert.equal(frames.filter(frame => frame.event === 'subagent_task').length, beforeTemporary);

    socket.terminate();
    socket = undefined;
    await bridge.close();
    bridge = undefined;
    await runtime.close();
    const sessions = await openSessionStore({ workspace: target.workspaceRoot, sessionsRoot: target.stateRoot });
    const abandoned = { ...done, task_id: '33333333-2222-4444-8888-111111111111', state: 'running', result: 'Checkpoint finding',
      receipts: { pending: 'accepted' }, completed_at: null };
    try {
      const persisted = await sessions.state.snapshot(snapshot => snapshot.all("SELECT key FROM sessions WHERE json_extract(metadata,'$.session_type')='subagent'"));
      assert.equal(persisted.length, 2);
      await sessions.state.createSubagent(key, generation, 'subagent:' + abandoned.task_id,
      { subagent_task: abandoned }, 'Previously admitted fixture', new AbortController().signal); }
    finally { await sessions.close(); }
    runtime = await launch();
    manager = runtime.internal.subagents!;
    assert.equal((await manager.check(owner, running.task_id)).state, 'done');
    const recovered = await manager.check(owner, abandoned.task_id);
    assert.equal(recovered.state, 'interrupted');
    assert.equal(recovered.receipts.pending, 'undelivered');
    assert.equal(recovered.partial, true);
    assert.equal(childRequests.length, 2);
  } finally {
    releaseChild?.();
    releaseFollowup?.();
    releaseParent?.();
    socket?.terminate();
    const closed = await Promise.allSettled([bridge?.close(), runtime?.close()]);
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
    for (const item of closed) if (item.status === 'rejected') throw item.reason;
  }
});

test('queued children retain their captured file restrictions and parent cancellation waits for physical cleanup', { timeout: 12_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-subagent-cancel-'));
  const workspace = join(directory, 'workspace');
  await mkdir(workspace);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'state') });
  const scope = await WorkspaceScope.create(workspace, 'restricted');
  const admission = new RuntimeAdmission();
  const manager = new GatewaySubagents({ sessions: store.state, context: new ContextBuilder(workspace), dataDirectory: workspace,
    admission, concurrency: 1, maxIterations: 2, maxResultChars: 4000,
    archive: { archive: async spec => {
      assert.equal(spec.persist, false);
      assert.deepEqual(spec.tools, []);
      assert.ok(spec.sourceMessages.every(message => message.role !== 'system'));
      assert.equal(spec.fallbackMaxTokens, 128);
      return String(spec.sourceMessages[0]?.content).startsWith('Archive this task') ? 'A bounded private task summary' : null;
    } },
  });
  const outcome = { content: 'Child stopped', reasoning_content: null, finish_reason: 'stop', tool_calls: [], usage: null } satisfies ChatResponse;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  const tools = { definitions: [], validate: () => [], execute: async () => ({ status: 'ok' as const, content: '' }) };
  try {
    const parent = await store.state.get('websocket:slow-cleanup');
    await store.state.prepareInput(parent);
    const owner = { key: parent.key, generation: parent.generation, turnId: 'owner', durable: true, logContent: true };
    const privateParent = await store.state.get('websocket:private-capture');
    await store.state.prepareInput(privateParent);
    const temporary = { ...owner, key: privateParent.key, generation: privateParent.generation, durable: false, logContent: false };
    const forbiddenA = join(workspace, 'parent-a'), forbiddenB = join(workspace, 'parent-b');
    const base = { inline: false, scope, tools };
    const signal = new AbortController().signal;
    const first = await withFileExclusions([forbiddenA], () => manager.create({ ...base, owner, text: 'Held child',
      runtime: { runtimeId: 'test', modelName: 'fixture', maxTokens: 128, contextWindowTokens: 8192, temperature: 0,
        model: { chatStream: async () => { entered = true; await held; return outcome; } } },
    }, signal));
    await until(() => entered || undefined, 'held child was not admitted');
    let exclusions: ReturnType<typeof currentFileExclusions> | undefined;
    const queued = withFileExclusions([forbiddenB], () => manager.create({ ...base, owner: temporary, text: 'Private child',
      runtime: { runtimeId: 'test', modelName: 'fixture', maxTokens: 128, contextWindowTokens: 8192, temperature: 0,
        model: { chatStream: async () => { exclusions = currentFileExclusions(); return outcome; } } },
    }, signal));
    assert.equal((await manager.cancel(owner, first.task_id)).state, 'stopping');
    let cleaned = false;
    const cleanup = manager.cancelParent(owner.key).then(() => { cleaned = true; });
    await delay(30);
    assert.equal(cleaned, false);
    assert.equal(exclusions, undefined);
    release();
    await cleanup;
    assert.equal((await manager.check(owner, first.task_id)).state, 'cancelled');
    assert.equal((await queued).state, 'done');
    const captured = exclusions as ReturnType<typeof currentFileExclusions> | undefined;
    assert.ok(captured);
    assert.ok(captured.all.includes(forbiddenB));
    assert.ok(captured.all.includes(join(workspace, 'memory')));
    assert.ok(!captured.all.includes(forbiddenA));
    assert.ok(captured.writes.includes(join(workspace, 'HEARTBEAT.md')));
    let compactedRequests = 0;
    const compactedRuntime = { runtimeId: 'test', modelName: 'fixture', maxTokens: 128, contextWindowTokens: 4096, temperature: 0,
      model: { chatStream: async (request: Parameters<AgentModel['chatStream']>[0]) => {
        assert.match(JSON.stringify(request.messages), /A bounded private task summary/);
        compactedRequests++;
        return outcome;
      } },
    };
    const compacted = await manager.create({ ...base, owner: temporary, text: 'Archive this task ' + 'x'.repeat(3000), runtime: compactedRuntime }, signal);
    assert.equal(compacted.state, 'done');
    const overflow = await manager.create({ ...base, owner: temporary, text: 'Cannot archive this task ' + 'x'.repeat(3000), runtime: compactedRuntime }, signal);
    assert.equal(overflow.state, 'error');
    assert.equal(overflow.stop_reason, 'context_window_exceeded');
    assert.equal(compactedRequests, 1);
  } finally {
    release();
    await manager.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a terminal child survives a gateway SIGKILL before parent admission, and only its original generation receives it', { timeout: 35000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-child-outbox-'));
  const source = { configRoot: join(root, 'source-config'), stateRoot: join(root, 'source-state'), workspaceRoot: join(root, 'source-work') };
  const target = { configRoot: join(root, 'config'), stateRoot: join(root, 'state'), workspaceRoot: join(root, 'work') };
  const requests: ConfigObject[] = [];
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()) as ConfigObject);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end('data: {"choices":[{"delta":{"content":"Public parent summary"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert.ok(address && typeof address === 'object');
  const providerBase = 'http://127.0.0.1:' + address.port + '/v1';
  const launch = () => startIsolatedDevelopmentGateway({ enabled: true, subagentFixture: true,
    source, target, providerBase, secret: 'synthetic', version: '0.4.2', model: 'synthetic' });
  let sessions: Awaited<ReturnType<typeof openSessionStore>> | undefined, runtime: Awaited<ReturnType<typeof launch>> | undefined;
  let bridge: Awaited<ReturnType<typeof startInternalWebUIBridge>> | undefined;
  try {
    for (const path of Object.values(source)) await mkdir(path);
    const child = spawn(process.execPath, [fileURLToPath(new URL('./gateway-subagent-crash-child.ts', import.meta.url)), root, providerBase], { timeout: 15000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [exit, signal] = await once(child, 'close');
    assert.equal(exit, null, stderr);
    assert.equal(signal, 'SIGKILL', stderr);
    assert.equal(requests.length, 0);
    const [current, retired, stopped] = JSON.parse(stdout) as { key: string; childKey: string; id: string; generation: string }[];
    sessions = await openSessionStore({ workspace: target.workspaceRoot, sessionsRoot: target.stateRoot });
    const state = sessions.state, initial = await state.get(current.key);
    assert.equal(initial.lastArchived, 2);
    assert.equal(initial.metadata.pending_user_turn, true);
    assert.equal(initial.messages.some(row => row.subagent_task_id === current.id), false);
    const childBefore = await state.get(current.childKey);
    assert.equal((childBefore.metadata.subagent_task as ConfigObject).state, 'done');
    assert.equal(childBefore.metadata._subagent_notice_pending, true);
    await state.reset(retired.key);
    const replacement = await state.get(retired.key);
    assert.notEqual(replacement.generation, retired.generation);
    runtime = await launch();
    await delay(100);
    assert.equal(requests.length, 0);
    assert.equal((await state.readHeader(current.childKey))?.metadata._subagent_notice_pending, true);
    await runtime.internal.subagents!.cancelParent(stopped.key);
    assert.equal((await state.readHeader(stopped.childKey))?.metadata._subagent_notice_pending, undefined);
    await state.finishTurn(await state.get(stopped.key));
    await state.finishTurn(await state.get(current.key));
    await until(async () => (await state.readHeader(current.childKey))?.metadata._subagent_notice_pending === undefined ? true : undefined,
      'parent admission did not settle the durable delivery');
    const recovered = await state.get(current.key);
    assert.equal(recovered.lastArchived, initial.lastArchived);
    assert.deepEqual(recovered.messages.slice(0, initial.lastArchived), initial.messages.slice(0, initial.lastArchived));
    assert.equal(recovered.messages.filter(row => row.subagent_task_id === current.id).length, 1);
    assert.match(JSON.stringify(recovered.messages), /Public parent summary/);
    assert.equal(requests.length, 1);
    assert.match(JSON.stringify(requests[0].messages), /Private child finding for report-restart/);
    assert.doesNotMatch(JSON.stringify(requests[0].messages), /Prior archived parent reply|Private child finding for report-(retired|stopped)/);
    assert.equal(requests[0].tools, undefined);
    const childAfter = await state.get(current.childKey);
    assert.deepEqual(childAfter.messages, childBefore.messages);
    assert.deepEqual(childAfter.metadata.subagent_task, childBefore.metadata.subagent_task);
    assert.deepEqual((await state.get(retired.key)).messages, replacement.messages);
    bridge = await startInternalWebUIBridge(runtime);
    const boot = await fetch(bridge.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } }).then(response => response.json());
    const thread = await fetch(runtime.gateway.url + '/api/sessions/' + encodeURIComponent(current.key) + '/webui-thread',
      { headers: { Authorization: 'Bearer ' + boot.api_token } });
    assert.equal(thread.status, 200);
    const display = JSON.stringify(await thread.json());
    assert.match(display, /Public parent summary/);
    assert.doesNotMatch(display, /Private child finding|subagent_notice_pending/);
    await bridge.close();
    bridge = undefined;
    await runtime.close();
    runtime = undefined;

    // Reproduce the durable state if the first gateway had died after writing
    // the parent's report and before clearing the terminal child's receipt.
    await state.updateMetadata(current.childKey, { _subagent_notice_pending: true });
    runtime = await launch();
    await until(async () => (await state.readHeader(current.childKey))?.metadata._subagent_notice_pending === undefined ? true : undefined,
      'already admitted report did not settle the surviving receipt');
    assert.equal(requests.length, 1);
    assert.equal((await state.get(current.key)).messages.filter(row => row.subagent_task_id === current.id).length, 1);
  } finally {
    await bridge?.close();
    await runtime?.close();
    await sessions?.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

for (const boundary of ['prepared', 'dispatching']) test(`idle child summary recovery after SIGKILL at ${boundary}`, { timeout: 35000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-child-summary-'));
  const source = { configRoot: join(root, 'source-config'), stateRoot: join(root, 'source-state'), workspaceRoot: join(root, 'source-work') };
  const target = { configRoot: join(root, 'config'), stateRoot: join(root, 'state'), workspaceRoot: join(root, 'work') };
  const requests: ConfigObject[] = [];
  let child: ReturnType<typeof spawn> | undefined;
  const provider = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    requests.push(JSON.parse(Buffer.concat(parts).toString()) as ConfigObject);
    if (boundary === 'dispatching' && requests.length === 1) {
      child?.kill('SIGKILL');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end('data: {"choices":[{"delta":{"content":"Settled parent summary"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert.ok(address && typeof address === 'object');
  const providerBase = 'http://127.0.0.1:' + address.port + '/v1';
  let sessions: Awaited<ReturnType<typeof openSessionStore>> | undefined, runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined;
  let bridge: Awaited<ReturnType<typeof startInternalWebUIBridge>> | undefined, socket: WebSocket | undefined;
  try {
    for (const path of Object.values(source)) await mkdir(path);
    child = spawn(process.execPath, [fileURLToPath(new URL('./gateway-subagent-crash-child.ts', import.meta.url)), root, providerBase, boundary], { timeout: 15000 });
    let stdout = '', stderr = '';
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    const [exit, signal] = await once(child, 'close');
    assert.equal(exit, null, stderr);
    assert.equal(signal, 'SIGKILL', stderr);
    const [task] = JSON.parse(stdout) as { key: string; childKey: string; id: string }[];
    const contacted = boundary === 'dispatching' ? 1 : 0;
    assert.equal(requests.length, contacted);
    sessions = await openSessionStore({ workspace: target.workspaceRoot, sessionsRoot: target.stateRoot });
    const state = sessions.state;
    assert.equal((await state.readHeader(task.childKey))?.metadata._subagent_notice_pending, true);
    const unsettled = await state.get(task.key);
    assert.equal(unsettled.messages.filter(row => row.subagent_task_id === task.id).length, 1);
    assert.doesNotMatch(JSON.stringify(unsettled.messages), /Settled parent summary/);
    runtime = await startIsolatedDevelopmentGateway({ enabled: true, subagentFixture: true,
      source, target, providerBase, secret: 'synthetic', version: '0.4.2', model: 'synthetic' });

    if (boundary === 'dispatching') {
      await delay(300);
      assert.equal(requests.length, contacted);
      assert.equal((await state.readHeader(task.childKey))?.metadata._subagent_notice_pending, true);
      bridge = await startInternalWebUIBridge(runtime);
      const boot = await fetch(bridge.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } }).then(response => response.json());
      socket = new WebSocket(boot.ws_url + '?token=' + encodeURIComponent(boot.token));
      const frames: ConfigObject[] = [];
      socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
      await once(socket, 'open');
      const retry = (request: string, confirmed: boolean, key = task.key) => {
        socket!.send(JSON.stringify({ type: 'webui_request', request_id: request, action: 'subagent.resume_summary',
          payload: { session_key: key, task_id: task.id, confirmed } }));
        return until(() => frames.find(frame => frame.request_id === request), 'missing summary recovery receipt');
      };
      assert.equal((await retry('unconfirmed-summary', false)).ok, false);
      assert.equal((await retry('wrong-summary-owner', true, 'websocket:another-parent')).ok, false);
      assert.equal(requests.length, contacted);
      const retries = await Promise.all([retry('confirmed-summary', true), retry('duplicate-summary', true)]);
      assert.equal(retries.filter(result => result.ok === true).length, 1);
    }

    await until(async () => (await state.readHeader(task.childKey))?.metadata._subagent_notice_pending === undefined ? true : undefined,
      'completed summary did not settle the child notice');
    assert.equal(requests.length, contacted + 1);
    for (const request of requests) {
      assert.equal(request.tools, undefined);
      assert.equal((request.messages as ConfigObject[]).filter(row => String(row.content).includes('Private child finding')).length, 1);
    }
    const committed = await state.get(task.key);
    assert.equal(committed.messages.filter(row => row.subagent_task_id === task.id).length, 1);
    assert.equal(committed.messages.filter(row => row.content === 'Settled parent summary').length, 1);
    assert.equal(committed.lastArchived, unsettled.lastArchived);
    assert.deepEqual(committed.messages.slice(0, unsettled.lastArchived), unsettled.messages.slice(0, unsettled.lastArchived));
  } finally {
    child?.kill('SIGKILL');
    socket?.terminate();
    await bridge?.close();
    await runtime?.close();
    await sessions?.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
