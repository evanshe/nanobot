import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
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
  let releaseChild: (() => void) | undefined;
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
        } else if (latest === 'New child information') delta = { content: 'Child answer after receiving the message' };
        else delta = { content: 'Queued child unexpectedly ran' };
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
    const done = await until<SubagentStatus>(async () => {
      const status = await manager.check(owner, running.task_id);
      return status.state === 'done' ? status : undefined;
    }, 'child did not complete');
    assert.equal(done.receipts[String(receipt.message_id)], 'delivered');
    assert.match(String(done.result), /after receiving the message/);
    const completed = await fetch(taskEndpoint + '/' + running.task_id + '/webui-thread', { headers: auth });
    assert.match(JSON.stringify(await completed.json()), /after receiving the message/);
    const missed = await fetch(taskEndpoint + '?scope=window', { headers: auth });
    assert.deepEqual((await missed.json()).tasks, []);
    const tracked = await fetch(taskEndpoint + '?scope=window&track=' + running.task_id, { headers: auth });
    assert.equal((await tracked.json()).tasks[0].task_id, running.task_id);

    assert.equal(childRequests.length, 2);
    await until(() => frames.find(frame => frame.event === 'message' && String(frame.text).includes('after receiving the message')), 'durable terminal notice not displayed');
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
    socket?.terminate();
    const closed = await Promise.allSettled([bridge?.close(), runtime?.close()]);
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
    for (const item of closed) if (item.status === 'rejected') throw item.reason;
  }
});
