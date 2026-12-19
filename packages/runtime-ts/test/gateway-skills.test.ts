import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rename, chmod, lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentLoop, ContextBuilder, MessageBus, GatewayChat, openSessionStore, startGatewayHttp, loadConfig, saveConfig } from '@nanobot/runtime';
import type { AgentRuntime, ConfigObject } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewayRuntimeSettings } from '../src/gateway/runtime-settings.ts';
import { GatewaySkills } from '../src/gateway/skills.ts';
import { GatewayMutations } from '../src/gateway/mutations.ts';
test('authenticated local skill catalog/detail and internal enabled/delete state match Python without crossing workspace boundaries', { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-skills-')), workspace = join(directory, 'node-workspace'), pythonWorkspace = join(directory, 'python-workspace'), builtin = join(directory, 'builtin'), outside = join(directory, 'outside'), configPath = join(directory, 'node-config', 'config.json'), pythonPath = join(directory, 'python-config', 'config.json');
  for (const root of [workspace, pythonWorkspace, builtin, outside]) await mkdir(root);
  const alpha = '---\ndescription: " Synthetic alpha "\nalways: true\n---\nSYNTH_ALPHA_INSTRUCTIONS\n', missing = '---\ndescription: Synthetic missing\nmetadata: {"nanobot":{"requires":{"bins":["synthetic-missing-cli"],"env":["SYNTH_SKILL_MISSING"]},"install":[{"kind":"apt","package":"test \' package","id":"deps","label":"Synthetic prerequisites"}]}}\n---\nSynthetic missing body\n';
  await writeFile(join(outside, 'SKILL.md'), '---\ndescription: Synthetic linked\n---\nSYNTH_OUTSIDE_CANARY\n');
  for (const root of [workspace, pythonWorkspace]) { for (const [name, text] of [['alpha', alpha], ['missing', missing], ['null-metadata', '---\nmetadata: {nanobot: null, openclaw: {requires: {bins: [synthetic-missing-cli]}}}\n---\nSynthetic metadata precedence\n']]) { await mkdir(join(root, 'skills', name), { recursive: true }); await writeFile(join(root, 'skills', name, 'SKILL.md'), text); } await symlink(outside, join(root, 'skills', 'linked')); }
  await mkdir(join(builtin, 'built')); await writeFile(join(builtin, 'built', 'SKILL.md'), '---\ndescription: Synthetic builtin\n---\nSynthetic builtin body\n');
  const options = { home: directory, userHome: directory, env: { PATH: '' }, timezone: 'UTC' };
  for (const [path, root] of [[configPath, workspace], [pythonPath, pythonWorkspace]]) { const config = await loadConfig(path, options); config.data.agents.defaults.workspace = root; config.data.agents.defaults.timezoneMode = 'manual'; config.data.agents.defaults.disabledSkills = ['alpha']; await saveConfig(config); }
  const configuration = new GatewayConfiguration(configPath, options), context = new ContextBuilder(workspace, { builtinSkillsDirectory: builtin, environment: { PATH: '' } }), skills = await GatewaySkills.create({ workspace, builtinDirectory: builtin, configuration, context, environment: { PATH: '' } });
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>(), loop = new AgentLoop({ state: store.state, bus, context, dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => { throw new Error('no model needed'); } });
  const chat = new GatewayChat(loop, store.state, bus), owner = new GatewayMutations(chat, { skills, admission: bus.admission, hasAutomations: async () => false }), gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', skills });
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  async function expected(action: string, payload: ConfigObject = {}) {
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-skills-reference.py', import.meta.url))], { cwd: root, env: { PATH: '', PYTHONPATH: root, HOME: directory, NANOBOT_HOME: join(directory, 'isolated-home') } }); let output = '', errors = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; }); child.stdin.end(JSON.stringify({ action, workspace: pythonWorkspace, config: pythonPath, builtin, ...payload })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); return JSON.parse(output);
  }
  try {
    assert.doesNotMatch(await context.buildSystemPrompt(), /SYNTH_ALPHA_INSTRUCTIONS/);
    assert.equal((await fetch(gateway.url + '/api/webui/skills')).status, 401); const token = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(), headers = { Authorization: `Bearer ${token.api_token}` };
    let catalog = await (await fetch(gateway.url + '/api/webui/skills', { headers })).json(); assert.deepEqual(catalog, await expected('read')); assert.doesNotMatch(JSON.stringify(catalog), /SKILL.md|node-workspace|outside/);
    const detail = await (await fetch(gateway.url + '/api/webui/skills/missing', { headers })).json(); assert.deepEqual(detail, await expected('detail', { name: 'missing' })); assert.match(detail.install_options[0].command, /^sudo apt-get install/); assert.equal(detail.available, false);
    assert.equal((await fetch(gateway.url + '/api/webui/skills/%2E%2E%2Foutside', { headers })).status, 400); assert.equal((await fetch(gateway.url + '/api/webui/skills/search?q=synthetic', { headers })).status, 501);
    const enabled = await owner.request(true, { request_id: 'skill:enable', action: 'skill.update', payload: { name: 'alpha', enabled: true } }); assert.deepEqual(enabled.result, await expected('update', { name: 'alpha', enabled: true })); assert.match(await context.buildSystemPrompt(), /SYNTH_ALPHA_INSTRUCTIONS/);
    const disabled = await owner.request(true, { request_id: 'skill:disable', action: 'skill.update', payload: { name: 'missing', enabled: false } }); assert.deepEqual(disabled.result, await expected('update', { name: 'missing', enabled: false }));
    const denied = await owner.request(true, { request_id: 'skill:remote-delete', action: 'skill.delete', payload: { name: 'missing' } }); assert.equal((denied.error as ConfigObject).status, 403); assert.ok(await lstat(join(workspace, 'skills', 'missing')));
    if (process.getuid?.() !== 0) {
      const before = await readFile(configPath, 'utf8'); await chmod(join(directory, 'node-config'), 0o500);
      try { await assert.rejects(skills.delete({ name: 'missing' }, true)); } finally { await chmod(join(directory, 'node-config'), 0o700); }
      assert.equal(await readFile(configPath, 'utf8'), before); assert.equal(await readFile(join(workspace, 'skills', 'missing', 'SKILL.md'), 'utf8'), missing);
    }
    for (const name of ['missing', 'linked']) { const result = await owner.request(true, { request_id: 'skill:delete:' + name, action: 'skill.delete', payload: { name } }, { localBrowser: true }); assert.equal(result.ok, true); assert.deepEqual(result.result, await expected('delete', { name })); }
    assert.equal(await readFile(join(outside, 'SKILL.md'), 'utf8'), '---\ndescription: Synthetic linked\n---\nSYNTH_OUTSIDE_CANARY\n');
    const built = await owner.request(true, { request_id: 'skill:built', action: 'skill.delete', payload: { name: 'built' } }, { localBrowser: true }); assert.equal((built.error as ConfigObject).status, 403);
    const runtime = new GatewayRuntimeSettings(configuration); await Promise.all([runtime.update({ 'gateway.port': 9913 }), skills.update({ name: 'alpha', enabled: false })]); const persisted = await loadConfig(configPath, options); assert.equal(persisted.data.gateway.port, 9913); assert.deepEqual(persisted.data.agents.defaults.disabledSkills, ['alpha']); assert.doesNotMatch(await context.buildSystemPrompt(), /SYNTH_ALPHA_INSTRUCTIONS/);
    catalog = await skills.read(); const reconstructed = await GatewaySkills.create({ workspace, builtinDirectory: builtin, configuration: new GatewayConfiguration(configPath, options), context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin, environment: { PATH: '' } }), environment: { PATH: '' } }); assert.deepEqual(await reconstructed.read(), catalog);
    const escape = join(directory, 'escape'); await mkdir(join(escape, 'unsafe'), { recursive: true }); await writeFile(join(escape, 'unsafe', 'SKILL.md'), 'Synthetic protected skill'); await rename(join(workspace, 'skills'), join(workspace, 'saved-skills')); await symlink(escape, join(workspace, 'skills'));
    const guarded = await owner.request(true, { request_id: 'skill:escape', action: 'skill.delete', payload: { name: 'unsafe' } }, { localBrowser: true }); assert.equal((guarded.error as ConfigObject).status, 403); assert.equal(await readFile(join(escape, 'unsafe', 'SKILL.md'), 'utf8'), 'Synthetic protected skill');
  } finally { await owner.drain(); await gateway.close(); await chat.close(); await loop.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
