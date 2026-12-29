import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
import { GatewayAutomations } from '../src/gateway/automations.ts';
import { openSessionStore } from '../src/session/open.ts';
import { AutomationStorage } from '../src/gateway/automation-storage.ts';
import { AutomationExecutionSlots, GatewayCron } from '../src/gateway/cron.ts';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';

async function until<T>(query: () => T | undefined | Promise<T | undefined>, message: string): Promise<T> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const result = await query();
    if (result !== undefined) return result;
    await delay(20);
  }
  throw new Error(message);
}

const key = 'websocket:cron-fixture';
const baseJob = (now: number): ConfigObject => ({ id: 'synthetic-cron', name: 'Reminder',
  enabled: true, schedule: { kind: 'every', everyMs: 60_000 }, payload: { kind: 'agent_turn', message: 'A synthetic reminder',
    sessionKey: key, sessionGeneration: 'generation', originChannel: 'websocket', originChatId: 'cron-fixture' }, state: { nextRunAtMs: now + 45_000 },
  createdAtMs: now, updatedAtMs: now });
const auditRoot = (root: string) => join(root, 'config', 'cron');

test('execution slots bound ready automation and release cancelled waiters without admitting them', async () => {
  const slots = new AutomationExecutionSlots(), signal = new AbortController();
  const executing = new Map<string, () => void>();
  const start = (id: string, controller: AbortController) => slots.submit(async (turn, readySignal) => {
    await turn.beforeSubmit?.(readySignal);
    await new Promise<void>(resolve => { executing.set(turn.id, resolve); });
    executing.delete(turn.id);
    return turn.id;
  }, { id, key, kind: 'cron', generation: 'synthetic', label: id, prompt: id, history: id }, controller.signal);
  const active = Array.from({ length: 16 }, (_, index) => start(String(index), signal));
  await until(() => executing.size === 16 ? true : undefined, 'executing automation did not fill the slots');
  const cancelled = new AbortController();
  const waiting = start('cancelled', cancelled);
  const next = start('next', signal);
  assert.equal(executing.has('next'), false);
  cancelled.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  executing.get('0')!();
  await until(() => executing.has('next') ? true : undefined, 'next automation did not reuse the released slot');
  assert.equal(executing.has('cancelled'), false);
  assert.equal(executing.size, 16);
  for (const release of executing.values()) release();
  await Promise.all([...active, next]);
});

test('private cron preserves timing and recovers ambiguous and completed receipts without repeating a turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-cron-claim-'));
  const store = new AutomationStorage(join(root, 'config'), join(root, 'workspace'), async () => {});
  const admission = new RuntimeAdmission();
  let now = 1_800_000_000_000, calls = 0;
  const create = () => new GatewayCron(store, admission, async () => { calls++; return 'duplicate'; }, text => text, async () => 'generation', () => now);
  const directory = auditRoot(root), job = baseJob(now);
  const lastId = '1'.repeat(32), claimPath = join(directory, 'execution', createHash('sha256').update(String(job.id)).digest('hex') + '.json');
  const settings = join(directory, 'jobs.json');
  const claim = { run_id: lastId, job_id: job.id, session_key: key, started_at_ms: now - 1000,
    due_at_ms: now + 45_000, schedule: { kind: 'every', every_ms: 60_000, at_ms: null, expr: null, tz: null } };
  let cron = create();
  try {
    await store.write(settings, { version: 1, jobs: [job, { ...job, id: 'unsupported-timestamp', state: { nextRunAtMs: Number.MAX_SAFE_INTEGER + 1 } }] });
    await cron.start();
    assert.equal(await store.transaction(async ([job]) => job.state.next_run_at_ms), now + 45_000);
    const invalid = await store.cronTransaction(async jobs => jobs[1]);
    assert.equal(invalid.enabled, false);
    assert.equal(invalid.state.next_run_at_ms, null);
    assert.match(String(invalid.state.last_error), /unsupported timestamp/);
    await cron.close();

    await store.write(claimPath, claim);
    cron = create();
    await cron.start();
    const recovered = await store.transaction(async ([job]) => job.state);
    assert.equal(recovered.next_run_at_ms, now + 60_000);
    assert.equal(recovered.run_history[0].run_id, lastId);
    assert.match(String(recovered.last_error), /interrupted/);
    assert.equal(await store.readObject(claimPath), null);
    assert.equal(calls, 0);
    await cron.close();

    now += 1000;
    const completed = { ...claim, run_id: '2'.repeat(32), started_at_ms: now - 100, due_at_ms: recovered.next_run_at_ms };
    await store.write(claimPath, completed);
    await store.write(join(directory, 'runs', completed.run_id + '.json'), { ...completed, status: 'ok', response: 'Already finished', completed_at_ms: now });
    cron = create();
    await cron.start();
    const finalized = await store.transaction(async ([job]) => job.state);
    assert.equal(finalized.last_status, 'ok');
    assert.deepEqual(finalized.run_history.map(run => run.run_id), [lastId, completed.run_id]);
    assert.equal(calls, 0);
  } finally { await cron.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

test('a transient terminal audit write failure retries publication without a model replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-cron-audit-'));
  let calls = 0, refused = false, failNextAuditWrite = false;
  const now = 1_800_000_000_000, job = baseJob(now);
  const files = new AutomationStorage(join(root, 'config'), join(root, 'workspace'), async path => {
    if (failNextAuditWrite && path.includes('/cron/runs/')) {
      failNextAuditWrite = false;
      refused = true;
      throw new Error('simulated transient write refusal');
    }
  });
  const cron = new GatewayCron(files, new RuntimeAdmission(), async () => {
    calls++;
    failNextAuditWrite = true;
    return 'Known terminal answer';
  }, text => text, async () => 'generation', () => now);
  try {
    await files.write(join(auditRoot(root), 'jobs.json'), { version: 1, jobs: [job] });
    await cron.start();
    await files.transaction(([job], _triggers, save) => cron.run(job, [job], () => save('cron'), 'terminal-audit'));
    const state = await until(() => files.transaction(async ([job]) => job.state.last_status === 'ok' ? job.state : undefined), 'terminal result was not published');
    assert.equal(refused, true);
    assert.equal(calls, 1);
    const record = await files.readObject(join(auditRoot(root), 'runs', state.run_history[0].run_id + '.json'));
    assert.equal(record?.response, 'Known terminal answer');
  } finally { await cron.close(); await files.close(); await rm(root, { recursive: true, force: true }); }
});

test('external Cron tools cannot discover or change jobs from a replaced conversation generation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-external-cron-scope-'));
  const workspace = join(root, 'work'), sessions = await openSessionStore({ workspace, sessionsRoot: join(root, 'state') });
  const owner = new GatewayAutomations({ configRoot: join(root, 'config'), workspaceRoot: workspace, authorize: async () => {},
    sessions: sessions.state, defaults: { defaultWorkspace: workspace, defaultRestrictToWorkspace: true },
    cron: { admission: new RuntimeAdmission(), submit: async () => { throw new Error('fixture must not run'); }, external: channel => channel === 'weixin' } });
  const key = 'weixin:fixture-account', destination = { channel: 'weixin', chatId: 'fixture-account', metadata: {} };
  const schedule = { kind: 'every' as const, every_ms: 60_000, at_ms: null, expr: null, tz: null };
  try {
    const original = await sessions.state.get(key);
    const job = await owner.createCron({ key, destination, generation: original.generation, name: 'First', message: 'First receipt', schedule });
    assert.deepEqual((await owner.cronJobs(key, original.generation)).map(row => row.id), [job.id]);
    await sessions.state.reset(key);
    const current = await sessions.state.get(key);
    assert.notEqual(current.generation, original.generation);
    assert.deepEqual(await owner.cronJobs(key, original.generation), []);
    assert.deepEqual(await owner.cronJobs(key, current.generation), []);
    for (const generation of [original.generation, current.generation]) {
      for (const action of ['update', 'disable', 'delete']) {
        await assert.rejects(owner.mutate(action, { id: job.id, values: { name: 'Unexpected' } }, undefined, key, generation), /automation not found/);
      }
    }
    const next = await owner.createCron({ key, destination, generation: current.generation, name: 'Current', message: 'Current receipt', schedule });
    assert.deepEqual((await owner.cronJobs(key, current.generation)).map(row => row.id), [next.id]);
    await owner.mutate('disable', { id: next.id }, undefined, key, current.generation);
    assert.equal((await owner.cronJobs(key, current.generation))[0].enabled, false);
    const entries = (await owner.payload()).jobs as ConfigObject[];
    assert.equal(entries.find(row => row.id === job.id)?.name, 'First');
    assert.equal(entries.find(row => row.id === job.id)?.enabled, true);
  } finally { await owner.close(); await sessions.close(); await rm(root, { recursive: true, force: true }); }
});

test('Cron authoring, enabling, and rebind validate before publishing state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-cron-validation-'));
  const config = join(root, 'config'), workspace = join(root, 'work');
  const sessions = await openSessionStore({ workspace, sessionsRoot: join(root, 'state') });
  const now = Date.now();
  const files = new AutomationStorage(config, workspace, async () => {});
  const owner = new GatewayAutomations({ configRoot: config, workspaceRoot: workspace, authorize: async () => {},
    sessions: sessions.state, defaults: { defaultWorkspace: workspace, defaultRestrictToWorkspace: true },
    cron: { admission: new RuntimeAdmission(), submit: async () => { throw new Error('fixture must not run'); } } });
  try {
    const original = await sessions.state.get(key);
    await sessions.state.getWithInitialMetadata('websocket:other', { title: 'Other' });
    const oversized = 'x'.repeat(32_001);
    const interval = { kind: 'every' as const, every_ms: 9_007_199_254_740_000, at_ms: null, expr: null, tz: null };
    await assert.rejects(owner.createCron({ key, generation: original.generation, name: 'too long', message: 'Synthetic', schedule: interval }), /supported date range/);
    const job = baseJob(now);
    await files.write(join(config, 'cron', 'jobs.json'), { version: 1, jobs: [
      { ...job, enabled: false, payload: { ...(job.payload as ConfigObject), message: oversized } },
      { ...job, id: 'long-interval', enabled: false, schedule: { kind: 'every', everyMs: interval.every_ms } },
    ] });
    const before = await files.readText(join(config, 'cron', 'jobs.json'));
    await assert.rejects(owner.mutate('enable', { id: job.id }), /32,000 characters/);
    await assert.rejects(owner.mutate('enable', { id: 'long-interval' }), /supported date range/);
    const chats = await owner.chats(new URLSearchParams({ id: String(job.id) }));
    const target = (chats.chats as ConfigObject[]).find(row => row.title === 'Other')!;
    assert.ok(target);
    await assert.rejects(owner.mutate('change_chat', { id: job.id, values: { target_id: target.id, revision: chats.revision, message: oversized } }), /32,000 characters/);
    assert.equal(await files.readText(join(config, 'cron', 'jobs.json')), before);
  } finally { await owner.close(); await files.close(); await sessions.close(); await rm(root, { recursive: true, force: true }); }
});

test('real chat creates a zoned cron, serializes manual and timed turns, and audits only completed session output', { timeout: 35000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-cron-live-'));
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') };
  const target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') };
  for (const root of Object.values(source)) await mkdir(root);
  const unrelated = join(target.workspaceRoot, 'triggers');
  await mkdir(unrelated, { recursive: true });
  await writeFile(join(unrelated, 'triggers.json'), '{unowned damaged trigger data');
  const seen: ConfigObject[] = [];
  const answer = 'Synthetic scheduled result';
  let hold = false, release: (() => void) | undefined, blocked = 0, cronCalls = 0;
  const provider = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as ConfigObject;
      seen.push(body);
      const messages = body.messages as ConfigObject[], content = String(messages.at(-1)?.content);
      const cron = content.includes('The scheduled time has arrived.');
      if (cron) {
        cronCalls++;
        if (hold) {
          blocked++;
          await new Promise<void>(resolve => { release = resolve; response.once('close', resolve); });
        }
      }
      if (response.destroyed) return;
      const creation = content.includes('create a synthetic reminder') && messages.at(-1)?.role === 'user';
      const tool = creation ? [{ index: 0, id: 'function1', type: 'function', function: {
        name: 'cron', arguments: JSON.stringify({ action: 'add', name: 'Fixture reminder', message: 'Do synthetic work', cron_expr: '5 9 * * MON', tz: 'America/Vancouver' }),
      } }] : undefined;
      const text = cron ? answer : 'Synthetic conversation answer';
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: tool ? { tool_calls: tool } : { content: text }, finish_reason: tool ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    } catch { response.destroy(); }
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert.ok(address && typeof address !== 'string');
  const launch = () => startIsolatedDevelopmentGateway({ enabled: true, cronFixture: true, source, target, model: 'synthetic',
    providerBase: 'http://127.0.0.1:' + address.port + '/v1', version: '0.4.2', secret: 'synthetic' });
  let runtime: Awaited<ReturnType<typeof launch>> | undefined;
  let bridge: Awaited<ReturnType<typeof startInternalWebUIBridge>> | undefined;
  let socket: WebSocket | undefined;
  const frames: ConfigObject[] = [];
  let token: string;
  const connect = async () => {
    runtime = await launch();
    bridge = await startInternalWebUIBridge(runtime);
    const bootstrap = await fetch(bridge.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } }).then(r => r.json());
    token = bootstrap.api_token;
    socket = new WebSocket(bootstrap.ws_url + '?token=' + encodeURIComponent(bootstrap.token));
    socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'attach', chat_id: 'cron-fixture' }));
  };
  const send = (frame: ConfigObject) => socket!.send(JSON.stringify(frame));
  const mutate = (action: string, id: string, payload: ConfigObject) => {
    send({ type: 'webui_request', action: 'automation.' + action, request_id: id, payload });
    return until(() => frames.find(frame => frame.request_id === id), 'missing automation receipt');
  };
  const api = async (path: string) => {
    const response = await fetch(runtime!.gateway.url + path, { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const rows = async () => (await api('/api/webui/automations')).jobs as { id: string; schedule: ConfigObject; state: ConfigObject }[];
  try {
    await connect();
    assert.equal(await readFile(join(unrelated, 'triggers.json'), 'utf8'), '{unowned damaged trigger data');
    await assert.rejects(readFile(join(unrelated, '.lock')), { code: 'ENOENT' });
    send({ type: 'message', chat_id: 'cron-fixture', turn_id: 'create-fixture', content: 'Please create a synthetic reminder', webui: true, intent: 'create_automation' });
    await until(() => frames.find(frame => frame.event === 'turn_end' && frame.turn_id === 'create-fixture'), 'creation turn did not finish');
    let [created] = await rows();
    assert.equal(created.schedule.tz, 'America/Vancouver');
    assert.match(JSON.stringify(seen[0].messages), /Automations creation interface/);
    const beforeRefusals = await readFile(join(target.configRoot, 'cron', 'jobs.json'), 'utf8');
    const oversized = await mutate('update', 'oversized-interval', { id: created.id, values: { schedule: { kind: 'every', every_ms: 9_007_199_254_740_000 } } });
    assert.equal(oversized.ok, false);
    assert.match(String((oversized.error as ConfigObject).message), /supported date range/);
    const oversizedMessage = await mutate('update', 'oversized-message', { id: created.id, values: { message: 'x'.repeat(32_001) } });
    assert.equal(oversizedMessage.ok, false);
    assert.equal(await readFile(join(target.configRoot, 'cron', 'jobs.json'), 'utf8'), beforeRefusals);

    assert.ok((seen[0].tools as ConfigObject[]).some(tool => (tool.function as ConfigObject).name === 'cron'));
    assert.doesNotMatch(JSON.stringify(await api('/api/sessions/websocket%3Acron-fixture/webui-thread')), /Automations creation interface/);

    hold = true;
    const begin = await mutate('run', 'run-once', { id: created.id });
    assert.equal(begin.ok, true);
    await until(() => blocked === 1 ? true : undefined, 'model was not admitted');
    [created] = await rows();
    assert.equal(created.state.pending, true);
    assert.deepEqual(created.state.run_history, []);
    assert.equal((await mutate('run', 'duplicate-active', { id: created.id })).ok, false);
    hold = false;
    release?.();
    const result = await until(async () => {
      const [row] = await rows();
      return row.state.last_status === 'ok' ? row : undefined;
    }, 'completed run was not audited');
    const response = await api('/api/webui/automations/result?' + new URLSearchParams({ id: created.id, run_at_ms: String(result.state.last_run_at_ms) }));
    assert.deepEqual(response, { response: answer });
    assert.ok(frames.some(frame => (frame.source as ConfigObject | undefined)?.kind === 'cron' && frame.text === answer));
    assert.equal(cronCalls, 1);
    assert.ok(!(seen.find(body => JSON.stringify(body.messages).includes('The scheduled time has arrived.'))?.tools as ConfigObject[] | undefined)?.some(tool => (tool.function as ConfigObject).name === 'cron'));

    socket?.terminate();
    await bridge?.close();
    await runtime?.close();
    frames.length = 0;
    await connect();
    assert.equal((await mutate('run', 'run-once', { id: created.id })).ok, true);
    await delay(150);
    assert.equal(cronCalls, 1);

    const updated = await mutate('update', 'change-rule', { id: created.id, values: { schedule: { kind: 'every', every_ms: 350 } } });
    assert.equal(updated.ok, true);
    await until(() => cronCalls === 2 ? true : undefined, 'timer did not execute');
    assert.equal((await mutate('disable', 'disable-fixture', { id: created.id })).ok, true);
    await delay(400);
    assert.equal(cronCalls, 2);

    assert.equal((await mutate('update', 'slow-rule', { id: created.id, values: { schedule: { kind: 'every', every_ms: 60_000 } } })).ok, true);
    assert.equal((await mutate('enable', 'reenable-fixture', { id: created.id })).ok, true);
    hold = true;
    assert.equal((await mutate('run', 'cancel-fixture', { id: created.id })).ok, true);
    await until(() => blocked === 2 ? true : undefined, 'cancelled run never reached the model');
    send({ type: 'message', chat_id: 'cron-fixture', turn_id: 'cancel:stop', content: '/stop', webui: true });
    const failed = await until(async () => {
      const [row] = await rows();
      return row.state.last_status === 'error' ? row : undefined;
    }, 'cancelled run did not publish a terminal audit');
    assert.match(String(failed.state.last_error), /cancelled/i);
    assert.deepEqual(await api('/api/webui/automations/result?' + new URLSearchParams({ id: created.id, run_at_ms: String(failed.state.last_run_at_ms) })), { response: null });
    assert.equal(cronCalls, 3);
  } finally {
    release?.();
    socket?.terminate();
    await bridge?.close();
    await runtime?.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
