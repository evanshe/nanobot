import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentLoop, ContextBuilder, MessageBus, GatewayChat, openSessionStore, startGatewayHttp } from '@nanobot/runtime';
import type { AgentRuntime, ConfigObject } from '@nanobot/runtime';
import { GatewaySidebarState, normalizeSidebar } from '../src/gateway/sidebar.ts';
import { GatewayMutations } from '../src/gateway/mutations.ts';
test('sidebar normalization matches Python and authenticated reads/internal writes preserve archives across reopen', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-sidebar-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin'), path = join(directory, 'config', 'webui', 'sidebar-state.json');
  await mkdir(workspace); await mkdir(builtin); await mkdir(join(directory, 'config', 'webui'), { recursive: true });
  const raw: ConfigObject = { pinned_keys: [' websocket:one ', 'websocket:one', '', false], session_order: ['websocket:two', 'websocket:one'], title_overrides: { ' websocket:one ': ' Synthetic title ', bad: '' }, project_name_overrides: { project: 'Project name' }, tags_by_key: { 'websocket:one': [' tag ', 'tag', '', 2] }, collapsed_groups: { a: [], b: {}, c: 'false', d: 0 }, workbench: { version: 1, tabs: { a: { explicit: true, paneKeys: ['websocket:one', 'websocket:two'], layoutPaneKeys: ['websocket:two'], layout: 'bsp', splitRatios: [0.01, 0.33333, 2, 0.4] }, b: { explicit: true, paneKeys: ['websocket:one'] }, c: { paneKeys: ['websocket:three'] } } }, view: { density: 'compact', show_archived: true, sort: 'manual' }, updated_at: null };
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-sidebar-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root } });
  let output = '', errors = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; }); child.stdin.end(JSON.stringify(raw));
  const [status] = await once(child, 'close'); assert.equal(status, 0, errors); assert.deepEqual(normalizeSidebar(raw), JSON.parse(output));
  let store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') });
  const bus = new MessageBus<AgentRuntime>(), loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => { throw new Error('no model is needed'); } });
  const chat = new GatewayChat(loop, store.state, bus), sidebar = new GatewaySidebarState(path, store.state), owner = new GatewayMutations(chat, { admission: bus.admission, sidebar, hasAutomations: async () => false });
  const gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', sidebar });
  let closed = false;
  try {
    for (const key of ['websocket:one', 'websocket:two']) { const session = await store.state.get(key); await store.state.prepareInput(session); }
    await writeFile(path, JSON.stringify({ ...raw, archived_keys: ['websocket:one', 'websocket:missing'] }));
    assert.equal((await fetch(gateway.url + '/api/webui/sidebar-state')).status, 401);
    const token = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json();
    const headers = { Authorization: `Bearer ${token.api_token}` }, initial = await (await fetch(gateway.url + '/api/webui/sidebar-state', { headers })).json();
    assert.deepEqual(initial.archived_keys, ['websocket:one']); assert.equal(await store.state.archivesImported(), true); assert.equal(Object.hasOwn(JSON.parse(await readFile(path, 'utf8')), 'archived_keys'), false);
    const before = await readFile(path, 'utf8');
    const archiveOnly = await owner.request(true, { request_id: 'sidebar:archive', action: 'sidebar.update', payload: { state: { ...initial, archived_keys: [] } } });
    assert.equal(archiveOnly.ok, true); assert.deepEqual((archiveOnly.result as ConfigObject).archived_keys, []); assert.equal(await readFile(path, 'utf8'), before);
    const changed = await owner.request(true, { request_id: 'sidebar:title', action: 'sidebar.update', payload: { state: { ...initial, title_overrides: { 'websocket:one': 'Updated synthetic title' }, archived_keys: ['websocket:two'] } } });
    assert.equal(changed.ok, true); const read = await (await fetch(gateway.url + '/api/webui/sidebar-state', { headers })).json(); assert.deepEqual(read, changed.result);
    assert.equal((await owner.request(false, { request_id: 'sidebar:denied', action: 'sidebar.update', payload: { state: {} } })).ok, false);
    await owner.drain(); await gateway.close(); await chat.close(); await loop.close(); await store.close(); closed = true;
    store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }); const reopened = new GatewaySidebarState(path, store.state);
    assert.deepEqual(await reopened.read(), read); await store.close();
  } finally { if (!closed) { await owner.drain(); await gateway.close(); await chat.close(); await loop.close(); await store.close(); } await rm(directory, { recursive: true, force: true }); }
});
