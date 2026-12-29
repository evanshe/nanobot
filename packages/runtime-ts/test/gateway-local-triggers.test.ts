import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { RuntimeAdmission } from '../src/bus/admission.ts';
import type { ConfigObject } from '../src/config/decoder.ts';
import { AutomationStorage } from '../src/gateway/automation-storage.ts';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { enqueueLocalTrigger, GatewayLocalTriggers } from '../src/gateway/local-triggers.ts';
import { openSessionStore, readOwnedSessionGeneration } from '../src/session/open.ts';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';

async function until<T>(observe: () => T | undefined | Promise<T | undefined>, label: string): Promise<T> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const result = await observe();
    if (result !== undefined) return result;
    await delay(20);
  }
  throw new Error(label);
}

test('private trigger queue retries a confirmed result publication and reconciles a crash without resending admitted input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-trigger-audit-'));
  let calls = 0, refusePublication = false;
  const storage = new AutomationStorage(join(root, 'config'), join(root, 'work'), async path => {
    if (refusePublication && path.includes('/local-triggers/runs/')) {
      refusePublication = false;
      throw new Error('synthetic terminal audit fault');
    }
  }, Date.now, true);
  const queue = new GatewayLocalTriggers(storage, new RuntimeAdmission(), async (turn, signal) => {
    signal.throwIfAborted();
    calls++;
    await turn.beforeSubmit?.(signal);
    refusePublication = true;
    return 'known response';
  }, async () => 'generation');
  try {
    const trigger = await queue.create('websocket:target', 'generation', ' Report ', 'creation', new AbortController().signal);
    await assert.rejects(enqueueLocalTrigger(storage, trigger.id, 'stale binding', async () => 'different generation'), /Bound session is unavailable/);
    const completed = await enqueueLocalTrigger(storage, trigger.id, 'queued while offline', async () => 'generation');
    const interrupted = await enqueueLocalTrigger(storage, trigger.id, 'previously admitted', async () => 'generation');
    const audit = join(storage.triggerRoot, 'runs', interrupted.id + '.json');
    await storage.write(audit, { ...await storage.readObject(audit), status: 'processing' });
    const inbox = join(storage.triggerRoot, 'inbox');
    queue.wake();
    const row = await until(() => storage.triggerTransaction(async ([row]) => row.run_history.length === 2 ? row : undefined), 'queue did not settle');
    assert.equal(calls, 1);
    assert.deepEqual(row.run_history.map(run => [run.run_id, run.status]), [[completed.id, 'ok'], [interrupted.id, 'error']]);
    assert.match(String(row.last_error), /interrupted/);
    assert.deepEqual(await storage.files(inbox), []);
    assert.equal((await storage.readObject(join(storage.triggerRoot, 'runs', completed.id + '.json')))?.response, 'known response');
  } finally { await queue.close(); await storage.close(); await rm(root, { recursive: true, force: true }); }
});

test('a real authenticated trigger command and private offline queue deliver once to their session after restart', { timeout: 35000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-trigger-live-'));
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') };
  const target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') };
  for (const path of Object.values(source)) await mkdir(path);
  const inputs: string[] = [];
  let released: (() => void) | undefined;
  const provider = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const part of request) chunks.push(part);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const content = String((body.messages as ConfigObject[]).at(-1)?.content);
      inputs.push(content);
      if (content === 'Long ordinary turn') await new Promise<void>(resolve => { released = resolve; response.once('close', resolve); });
      if (!response.destroyed) {
        const empty = (body.messages as ConfigObject[]).some(message => message.content === 'Empty model output');
        const exhausted = content === 'Budget exhaustion';
        const finalizing = content.includes('The tool-call budget for this turn is exhausted.');
        const answer = exhausted ? { tool_calls: [{ index: 0, id: 'fixture-budget', function: { name: 'missing_tool', arguments: '{}' } }] }
          : empty || finalizing ? {} : { content: 'Observed ' + content };
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end('data: ' + JSON.stringify({ choices: [{ delta: answer, finish_reason: exhausted ? 'tool_calls' : empty ? 'content_filter' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
      }
    } catch { response.destroy(); }
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert.ok(address && typeof address !== 'string');
  await mkdir(target.configRoot);
  await writeFile(join(target.configRoot, 'config.json'), JSON.stringify({
    agents: { defaults: { workspace: target.workspaceRoot, provider: 'openai', model: 'synthetic-model', maxToolIterations: 1 } },
    providers: { openai: { apiBase: 'http://127.0.0.1:' + address.port + '/v1', apiKey: 'SYN_TRIGGER_FIXTURE' } },
  }));
  const launch = () => startIsolatedDevelopmentGateway({ enabled: true, localTriggerFixture: true, source, target, secret: 'synthetic',
    providerBase: 'http://127.0.0.1:' + address.port + '/v1', apiKey: 'SYN_TRIGGER_FIXTURE', version: '0.4.2', model: 'synthetic-model' });
  let runtime: Awaited<ReturnType<typeof launch>> | undefined, bridge: Awaited<ReturnType<typeof startInternalWebUIBridge>> | undefined;
  let socket: WebSocket | undefined, token: string;
  const frames: ConfigObject[] = [], chat = 'private-trigger-fixture';
  const files = new AutomationStorage(target.configRoot, target.workspaceRoot, async () => {}, Date.now, true);
  const sessions = await openSessionStore({ workspace: target.workspaceRoot, sessionsRoot: target.stateRoot });
  const key = 'websocket:' + chat;
  const generation = (key: string) => readOwnedSessionGeneration(target.workspaceRoot, target.stateRoot, key, async () => {});
  const open = async () => {
    runtime = await launch();
    bridge = await startInternalWebUIBridge(runtime);
    const boot = await fetch(bridge.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } }).then(response => response.json());
    token = boot.api_token;
    socket = new WebSocket(boot.ws_url + '?token=' + encodeURIComponent(boot.token));
    socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'attach', chat_id: chat }));
  };
  const send = (value: ConfigObject) => socket!.send(JSON.stringify(value));
  const api = async (path: string) => {
    const response = await fetch(runtime!.gateway.url + path, { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const readRows = async () => (await api('/api/webui/automations')).jobs as { id: string; state: ConfigObject }[];
  try {
    await open();
    const commands = (await api('/api/commands')).commands as ConfigObject[];
    assert.ok(commands.some(command => command.command === '/trigger'));
    send({ type: 'message', chat_id: chat, turn_id: 'create-trigger', content: '/trigger Synthetic fixture', webui: true });
    const created = await until(() => frames.find(frame => frame.event === 'message' && frame.turn_id === 'create-trigger'), 'missing trigger command result');
    const id = String(created.text).match(/trg_[A-Z2-9]{8}/)?.[0];
    assert.ok(id);
    assert.equal(inputs.length, 0);
    await files.triggerTransaction(async ([trigger], save) => {
      trigger.enabled = false;
      delete trigger.session_generation;
      await save();
    });
    send({ type: 'webui_request', request_id: 'activate-copied-trigger', action: 'automation.enable', payload: { id } });
    const enabled = await until(() => frames.find(frame => frame.request_id === 'activate-copied-trigger'), 'no enable receipt');
    assert.equal(enabled.ok, true);
    assert.equal(await files.triggerTransaction(async ([trigger]) => trigger.session_generation), await generation(key));


    send({ type: 'message', chat_id: chat, turn_id: 'ordinary-busy', content: 'Long ordinary turn', webui: true });
    await until(() => released, 'ordinary turn did not start');
    const delivery = await enqueueLocalTrigger(files, id, '/stop', generation);
    await until(async () => (await readRows())[0]?.state.pending === true ? true : undefined, 'trigger did not wait in queue');
    assert.deepEqual(inputs, ['Long ordinary turn']);
    assert.equal((await files.readObject(join(files.triggerRoot, 'runs', delivery.id + '.json')))?.status, 'queued');
    released?.();
    await until(async () => (await readRows())[0]?.state.last_status === 'ok' ? true : undefined, 'queued turn did not finish');
    assert.deepEqual(inputs, ['Long ordinary turn', '/stop']);
    assert.ok(frames.some(frame => (frame.source as ConfigObject | undefined)?.kind === 'local_trigger' && frame.text === 'Observed /stop'));

    const protectedMeta = { pending_user_turn: true, runtime_checkpoint: { synthetic: 'original recovery' } };
    const interrupted = await sessions.state.get(key);
    Object.assign(interrupted.metadata, protectedMeta);
    await sessions.state.prepareInput(interrupted);
    const blocked = await enqueueLocalTrigger(files, id, 'Pending session input', generation);
    await until(async () => (await readRows())[0]?.state.pending === true ? true : undefined, 'trigger did not wait for session recovery');
    assert.equal((await files.readObject(join(files.triggerRoot, 'runs', blocked.id + '.json')))?.status, 'queued');
    const header = await sessions.state.readHeader(key);
    assert.equal(header?.metadata.pending_user_turn, true);
    assert.equal((header?.metadata.runtime_checkpoint as ConfigObject).synthetic, protectedMeta.runtime_checkpoint.synthetic);
    assert.deepEqual(inputs, ['Long ordinary turn', '/stop']);
    await sessions.state.finishTurn(await sessions.state.get(key));
    await until(async () => (await readRows())[0]?.state.last_run_at_ms === blocked.created_at_ms ? true : undefined, 'trigger did not start after recovery settled');

    socket?.terminate();
    await bridge?.close();
    await runtime?.close();
    frames.length = 0;
    const offline = await enqueueLocalTrigger(files, id, 'Offline synthetic delivery', generation);
    await mkdir(join(target.workspaceRoot, 'triggers', 'inbox'), { recursive: true });
    const spoof = join(target.workspaceRoot, 'triggers', 'inbox', 'unowned.json');
    await writeFile(spoof, JSON.stringify({ ...offline, content: 'UNOWNED WORKSPACE SPOOL' }));
    await open();
    await until(async () => (await readRows())[0]?.state.last_run_at_ms === offline.created_at_ms ? true : undefined, 'offline delivery did not finish');
    assert.deepEqual(inputs, ['Long ordinary turn', '/stop', 'Pending session input', 'Offline synthetic delivery']);
    assert.match(await readFile(spoof, 'utf8'), /UNOWNED WORKSPACE SPOOL/u);
    const params = new URLSearchParams({ id, kind: 'local_trigger', run_at_ms: String(offline.created_at_ms) });
    assert.deepEqual(await api('/api/webui/automations/result?' + params), { response: 'Observed Offline synthetic delivery' });
    const empty = await enqueueLocalTrigger(files, id, 'Empty model output', generation);
    const row = await until(async () => {
      const [row] = await readRows();
      return row?.state.last_run_at_ms === empty.created_at_ms ? row : undefined;
    }, 'empty output was not classified');
    assert.equal(row.state.last_status, 'error');
    assert.match(String(row.state.last_error), /without a final response/);
    const exhausted = await enqueueLocalTrigger(files, id, 'Budget exhaustion', generation);
    const failed = await until(async () => {
      const [row] = await readRows();
      return row?.state.last_run_at_ms === exhausted.created_at_ms ? row : undefined;
    }, 'iteration limit outcome was not classified');
    assert.equal(failed.state.last_status, 'error');
    assert.match(String(failed.state.last_error), /iteration limit without a final response/);
    await sessions.state.reset(key);
    await assert.rejects(enqueueLocalTrigger(files, id, 'after reset', generation), /Bound session is unavailable/);

  } finally {
    released?.();
    socket?.terminate();
    await bridge?.close();
    await runtime?.close();
    await files.close();
    await sessions.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('sixteen recovery-blocked conversations leave Cron and local trigger capacity for a healthy conversation', { timeout: 35000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-automation-capacity-'));
  const source = { configRoot: join(root, 'source-config'), stateRoot: join(root, 'source-state'), workspaceRoot: join(root, 'source-work') };
  const target = { configRoot: join(root, 'config'), stateRoot: join(root, 'state'), workspaceRoot: join(root, 'work') };
  const files = new AutomationStorage(target.configRoot, target.workspaceRoot, async () => {}, Date.now, true);
  const sessions = await openSessionStore({ workspace: target.workspaceRoot, sessionsRoot: target.stateRoot });
  const inputs: string[] = [];
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString()) as { messages: ConfigObject[] };
    inputs.push(String(messages.at(-1)?.content));
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end('data: {"choices":[{"delta":{"content":"Synthetic automation result"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert.ok(address && typeof address === 'object');
  let runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined;
  try {
    for (const path of Object.values(source)) await mkdir(path);
    const keys = Array.from({ length: 17 }, (_, index) => 'websocket:automation-' + index);
    const generations = new Map<string, string>();
    for (const [index, key] of keys.entries()) {
      const session = await sessions.state.get(key);
      generations.set(key, session.generation);
      if (index < 16) {
        session.metadata.pending_user_turn = true;
        session.metadata.runtime_checkpoint = { fixture: index };
        await sessions.state.prepareInput(session);
      }
    }
    const triggers = keys.map((key, index) => ({
      id: 'trg_AAAAAAA' + 'ABCDEFGHJKLMNPQRS'[index],
      name: 'Synthetic ' + index, enabled: true, channel: 'websocket',
      chatId: key.slice(10), sessionKey: key, sessionGeneration: generations.get(key)!,
    }));
    await files.write(join(files.triggerRoot, 'triggers.json'), { version: 1, triggers });
    const deliveries: { id: string }[] = [];
    const start = Date.now();
    for (const [index, trigger] of triggers.entries()) {
      deliveries.push(await enqueueLocalTrigger(files, trigger.id, 'Trigger capacity ' + index,
        async key => generations.get(key) ?? null, start + index));
    }
    runtime = await startIsolatedDevelopmentGateway({ enabled: true, cronFixture: true, localTriggerFixture: true,
      source, target, secret: 'synthetic', providerBase: 'http://127.0.0.1:' + address.port + '/v1',
      version: '0.4.2', model: 'synthetic' });
    const deadline = Date.now() + 25;
    await files.write(join(files.cronRoot, 'jobs.json'), { version: 1, jobs: keys.map((key, index) => ({
      id: 'capacity-' + index, name: 'Synthetic ' + index, enabled: true,
      schedule: { kind: 'at', atMs: deadline }, state: { nextRunAtMs: deadline },
      payload: { kind: 'agent_turn', message: 'Cron capacity ' + index, sessionKey: key,
        sessionGeneration: generations.get(key)!, originChannel: 'websocket', originChatId: key.slice(10) },
    })) });
    const audit = (index: number) => files.readObject(join(files.triggerRoot, 'runs', deliveries[index].id + '.json'));
    const cronStatus = (index: number) => files.cronTransaction(async jobs => jobs[index].state.last_status);
    await until(async () => (await audit(16))?.status === 'ok' && await cronStatus(16) === 'ok' ? true : undefined,
      'healthy trigger and Cron should finish before the blocked sessions recover');
    assert.equal(inputs.length, 2);
    assert.ok(inputs.includes('Trigger capacity 16'));
    assert.ok(inputs.some(text => text.includes('Cron capacity 16')));
    for (let index = 0; index < 16; index++) {
      assert.equal((await audit(index))?.status, 'queued');
      assert.equal(await cronStatus(index), null);
      assert.equal(((await sessions.state.readHeader(keys[index]))?.metadata.runtime_checkpoint as ConfigObject).fixture, index);
    }
    await sessions.state.finishTurn(await sessions.state.get(keys[0]));
    await until(async () => (await audit(0))?.status === 'ok' && await cronStatus(0) === 'ok' ? true : undefined,
      'both formerly blocked deliveries should run after that conversation settles');
    assert.equal(inputs.length, 4);
    assert.equal(inputs.filter(text => text === 'Trigger capacity 0').length, 1);
    assert.equal(inputs.filter(text => text.includes('Cron capacity 0')).length, 1);
  } finally {
    await runtime?.close();
    await sessions.close();
    await files.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
