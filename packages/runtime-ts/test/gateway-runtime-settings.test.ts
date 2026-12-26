import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, saveConfig, GatewayReadError } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { GatewayRuntimeSettings } from '../src/gateway/runtime-settings.ts';
test('internal runtime settings persist strict complete patches with Python allowlist parity and no partial writes', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-runtime-settings-')), nodePath = join(directory, 'node.json'), pythonPath = join(directory, 'python.json'), options = { home: directory, userHome: directory, env: {}, timezone: 'UTC' }, root = fileURLToPath(new URL('../../../', import.meta.url));
  const config = await loadConfig(nodePath, options); config.data.agents.defaults.timezone = 'UTC'; config.data.agents.defaults.timezoneMode = 'manual'; config.data.providers.openai.apiKey = 'synthetic-credential'; await saveConfig(config); await writeFile(pythonPath, await readFile(nodePath));
  const settings = new GatewayRuntimeSettings(nodePath, options);
  async function expected(values: ConfigObject) {
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-runtime-settings-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root, NANOBOT_HOME: join(directory, 'isolated-home') } });
    let output = '', errors = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; }); child.stdin.end(JSON.stringify({ path: pythonPath, values })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); return JSON.parse(output);
  }
  try {
    const before = await settings.read(), baseline = await expected({}); assert.deepEqual(before, baseline.runtimeConfig); assert.doesNotMatch(JSON.stringify(before), /synthetic-credential/);
    const values = { 'agents.defaults.max_tool_iterations': 7, 'gateway.port': 9911, 'tools.file.enable': false, 'tools.exec.timeout': 30, 'tools.ssrf_whitelist': ['127.0.0.1/32'], 'tools.image_generation.save_dir': 'generated/images' };
    const changed = await settings.update(values); assert.deepEqual(changed, await expected(values)); assert.equal(changed.changed, true);
    const saved = await readFile(nodePath, 'utf8'); assert.deepEqual(await settings.update(values), await expected(values)); assert.equal(await readFile(nodePath, 'utf8'), saved); assert.equal((await loadConfig(nodePath, options)).data.providers.openai.apiKey, 'synthetic-credential');
    const invalids: ConfigObject[] = [{ 'gateway.port': '9911' }, { 'gateway.port': true }, { 'gateway.port': 65536 }, { 'agents.defaults.model': 'not-allowlisted' }, { 'agents.defaults.max_tool_iterations': 0 }, { 'tools.image_generation.save_dir': '../outside' }, { 'tools.ssrf_whitelist': ['invalid'] }, { 'tools.exec.sandbox': 'invalid' }, { 'tools.webui_allow_remote_package_install': true }, { 'gateway.port': 9912, 'tools.exec.timeout': 'bad' }];
    for (const invalid of invalids) {
      const python = await expected(invalid); assert.ok(python.status >= 400); await assert.rejects(settings.update(invalid), error => error instanceof GatewayReadError && error.status === python.status); assert.equal(await readFile(nodePath, 'utf8'), saved);
    }
    for (const values of [{ 'tools.exec.allow_patterns': ['^echo .*$', 'git status'] }, { 'tools.exec.deny_patterns': ['rm\\s+-rf'] }, { 'tools.exec.sandbox_launcher': '', 'tools.exec.sandbox_rw_binds': [] }, { 'tools.exec.sandbox': 'bwrap', 'tools.exec.sandbox_launcher': '/usr/bin/true' }] as ConfigObject[]) assert.deepEqual(await settings.update(values), await expected(values));
    const configured = await settings.read(), savedPatterns = await readFile(nodePath, 'utf8');
    for (const values of [{ 'tools.exec.allow_patterns': ['['] }, { 'tools.exec.sandbox_launcher': '/synthetic/nonexistent-launcher' }, { 'tools.exec.sandbox_launcher': 'relative-launcher' }, { 'tools.exec.sandbox_launcher': '${SYNTH_MISSING_LAUNCHER}' }, { 'tools.exec.sandbox_rw_binds': ['/usr/bin'] }] as ConfigObject[]) { const python = await expected(values); assert.equal(python.status, 400); await assert.rejects(settings.update(values), error => error instanceof GatewayReadError && error.status === 400); assert.equal(await readFile(nodePath, 'utf8'), savedPatterns); }
    const reopened = new GatewayRuntimeSettings(nodePath, options); assert.deepEqual(await reopened.read(), configured);
  } finally { await settings.drain().catch(() => {}); await rm(directory, { recursive: true, force: true }); }
});

test('two config feature owners share ordered reload/save without losing disjoint changes', async () => {
  const { GatewayConfiguration } = await import('../src/gateway/configuration.ts');
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-config-owner-')), path = join(directory, 'config.json'), options = { home: directory, userHome: directory, env: {}, timezone: 'UTC' };
  const shared = new GatewayConfiguration(path, options), first = new GatewayRuntimeSettings(shared), second = new GatewayRuntimeSettings(shared);
  try {
    await Promise.all([first.update({ 'gateway.port': 9912 }), second.update({ 'agents.defaults.max_tool_iterations': 8 })]);
    const data = await first.read(); assert.equal(data['gateway.port'], 9912); assert.equal(data['agents.defaults.max_tool_iterations'], 8);
    const reopened = await loadConfig(path, options); assert.equal(reopened.data.gateway.port, 9912); assert.equal(reopened.data.agents.defaults.maxToolIterations, 8);
  } finally { await shared.drain(); await rm(directory, { recursive: true, force: true }); }
});
