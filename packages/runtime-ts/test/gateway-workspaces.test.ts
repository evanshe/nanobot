import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentLoop, ContextBuilder, MessageBus, GatewayChat, openSessionStore, startGatewayHttp } from '@nanobot/runtime';
import type { AgentRuntime, ConfigObject } from '@nanobot/runtime';
import { GatewayWorkspaces } from '../src/gateway/workspaces.ts';
import { GatewayMutations } from '../src/gateway/mutations.ts';
test('authenticated workspace browsing matches Python and internal owner selections persist without changing chat authority', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-workspaces-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin'), statePath = join(directory, 'config', 'webui', 'workspace-state.json'); await mkdir(workspace); await mkdir(builtin);
  for (const name of ['Alpha', 'Straße', 'Other', '.hidden']) await mkdir(join(workspace, name)); await symlink(join(workspace, 'Alpha'), join(workspace, 'alias')); await writeFile(join(workspace, 'not-a-directory'), 'synthetic');
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>(), loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => { throw new Error('no model needed'); } });
  const chat = new GatewayChat(loop, store.state, bus), defaults = { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }, workspaces = new GatewayWorkspaces(statePath, defaults), owner = new GatewayMutations(chat, { admission: bus.admission, workspaces, hasAutomations: async () => false }), gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', workspaces });
  try {
    assert.equal((await fetch(gateway.url + '/api/workspaces')).status, 401);
    const token = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(), headers = { Authorization: `Bearer ${token.api_token}` };
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    for (const query of [{}, { q: 'STRASSE' }, { path: join(workspace, 'Al'), partial: true }, { hidden: true }]) {
      const params = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, typeof value === 'boolean' ? value ? '1' : '0' : String(value)]));
      const actual = await (await fetch(gateway.url + '/api/workspaces/directories?' + params, { headers })).json();
      const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-workspaces-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root } });
      let output = '', errors = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; }); child.stdin.end(JSON.stringify({ workspace, ...query })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); assert.deepEqual(actual, JSON.parse(output));
    }
    assert.equal((await fetch(gateway.url + '/api/workspaces/directories?path=relative', { headers })).status, 400);
    const session = await store.state.get('websocket:synthetic'); session.metadata.workspace_scope = { project_path: workspace, access_mode: 'restricted' }; await store.state.prepareInput(session); const before = await store.state.read('websocket:synthetic');
    const resolved = await owner.request(true, { request_id: 'project:resolve', action: 'workspace.resolve_project', payload: { path: join(workspace, 'alias') } }); assert.deepEqual(resolved.result, { path: join(workspace, 'Alpha'), name: 'Alpha' });
    const favorite = await owner.request(true, { request_id: 'project:pin', action: 'workspace.favorite', payload: { path: join(workspace, 'alias'), pinned: true } }); assert.deepEqual((favorite.result as ConfigObject).favorite_projects, [{ path: join(workspace, 'Alpha'), name: 'Alpha' }]);
    assert.deepEqual(await store.state.read('websocket:synthetic'), before);
    const payload = await (await fetch(gateway.url + '/api/workspaces', { headers })).json(); assert.deepEqual(payload.favorite_projects, (favorite.result as ConfigObject).favorite_projects); assert.deepEqual(payload.recent_projects, [{ path: join(workspace, 'Alpha'), name: 'Alpha' }]); assert.equal(payload.default_scope.access_mode, 'restricted');
    const reopened = new GatewayWorkspaces(statePath, defaults); assert.deepEqual(await reopened.payload(), payload);
    const invalid = await owner.request(true, { request_id: 'project:bad', action: 'workspace.resolve_project', payload: { path: join(workspace, 'not-a-directory') } }); assert.equal((invalid.error as ConfigObject).status, 400);
    const persisted = await readFile(statePath, 'utf8'); assert.equal((await owner.request(false, { request_id: 'project:denied', action: 'workspace.favorite', payload: { path: join(workspace, 'Other'), pinned: true } })).ok, false); assert.equal(await readFile(statePath, 'utf8'), persisted);
    await rm(join(workspace, 'Alpha'), { recursive: true }); const unpinned = await owner.request(true, { request_id: 'project:unpin', action: 'workspace.favorite', payload: { path: join(workspace, 'Alpha'), pinned: false } }); assert.deepEqual((unpinned.result as ConfigObject).favorite_projects, []);
  } finally { await owner.drain(); await gateway.close(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
