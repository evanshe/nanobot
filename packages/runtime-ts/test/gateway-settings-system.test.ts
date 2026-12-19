import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '@nanobot/runtime';
import { settingsSystemPayload } from '../src/gateway/settings-system.ts';
test('internal settings system projection matches Python runtime/network/docs without activating configured services', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-settings-system-')), workspace = join(directory, 'workspace'), path = join(directory, 'config.json'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(workspace);
  try {
    for (const [index, version] of ['0.4.2', '0.4.2rc1', '0.4.2.post1'].entries()) {
      const raw = JSON.stringify({ agents: { defaults: { workspace, timezone: 'UTC', dream: { enabled: false, intervalH: 24, ...(index === 1 ? { cron: '5 3 * * *' } : {}) } } }, gateway: { host: '127.0.0.1', port: 8765, heartbeat: { enabled: false, intervalS: 30 } }, providers: { openai: { apiKey: 'SYNTH_PRIVATE_CREDENTIAL' } }, tools: { restrictToWorkspace: index !== 1, webuiAllowLocalServiceAccess: index === 1, ssrfWhitelist: ['192.0.2.0/24'], exec: { enable: false, pathPrepend: index ? '/synthetic' : '' }, mcpServers: { fixture: { command: 'SYNTH_NEVER_EXECUTED' } } } }); await writeFile(path, raw);
      const config = await loadConfig(path, { home: directory, userHome: directory, env: {}, timezone: 'UTC' }), access = index === 1 ? 'full' : 'default', options = { version, commit: 'f'.repeat(40), defaultAccessMode: access as 'full' | 'default', environment: {} }, actual = await settingsSystemPayload(config, options);
      const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-system-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', PYTHONPATH: root, HOME: directory } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ path, version, commit: options.commit, access })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); assert.deepEqual(actual, JSON.parse(output)); assert.doesNotMatch(JSON.stringify(actual), /SYNTH_PRIVATE_CREDENTIAL|SYNTH_NEVER_EXECUTED/); assert.equal(await readFile(path, 'utf8'), raw);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
