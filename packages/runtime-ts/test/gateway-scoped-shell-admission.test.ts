import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
test('scoped shell startup refuses insufficient backend, fake success launcher and a protected-directory bind without rewriting saved settings', { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-shell-admission-')), source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') }; for (const path of Object.values(source)) await mkdir(path); const options = { enabled: true, scopedExecTools: true, source, target, secret: 'synthetic', version: '0.4.2', model: 'synthetic-model', providerBase: 'http://127.0.0.1:1/v1' }; let runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined;
  try {
    runtime = await startIsolatedDevelopmentGateway(options); await runtime.close(); runtime = undefined; const path = join(target.configRoot, 'config.json'), saved = JSON.parse(await readFile(path, 'utf8'));
    for (const patch of [{ sandbox: '' }, { sandbox: 'bwrap', sandboxLauncher: '/usr/bin/true' }, { sandbox: 'bwrap', sandboxRwBinds: [source.workspaceRoot] }, { sandbox: 'bwrap', sandboxRoBinds: [target.configRoot] }]) { const next = structuredClone(saved); Object.assign(next.tools.exec, patch); const bytes = JSON.stringify(next); await writeFile(path, bytes); await assert.rejects(startIsolatedDevelopmentGateway(options), /confinement|boundary|outside|protected|pilot/); assert.equal(await readFile(path, 'utf8'), bytes); for (const root of Object.values(target)) assert.equal((await readdir(root)).some(name => name.startsWith('.sandbox-') || name.startsWith('.nanobot-sandbox-')), false); }
    await writeFile(path, JSON.stringify(saved)); runtime = await startIsolatedDevelopmentGateway(options);
  } finally { await runtime?.close(); await rm(directory, { recursive: true, force: true }); }
});
