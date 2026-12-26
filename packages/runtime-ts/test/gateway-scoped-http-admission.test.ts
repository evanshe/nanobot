import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
test('scoped direct HTTP startup refuses deferred Jina/proxy activation before saving settings', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-http-admission-')), source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') }; for (const path of Object.values(source)) await mkdir(path); const options = { enabled: true, scopedHttpTools: true, source, target, secret: 'synthetic', version: '0.4.2', model: 'synthetic-model', providerBase: 'http://127.0.0.1:1/v1' }; let runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined;
  try {
    runtime = await startIsolatedDevelopmentGateway(options); await runtime.close(); runtime = undefined; const path = join(target.configRoot, 'config.json'), saved = JSON.parse(await readFile(path, 'utf8')); assert.equal(saved.tools.web.fetch.useJinaReader, false);
    for (const jina of [false, true]) { const next = structuredClone(saved); if (jina) next.tools.web.fetch.useJinaReader = true; else { next.tools.web.useProxy = true; next.network.proxy = 'http://127.0.0.1:9'; } const bytes = JSON.stringify(next); await writeFile(path, bytes); await assert.rejects(startIsolatedDevelopmentGateway(options), /deferred Jina and proxy/); assert.equal(await readFile(path, 'utf8'), bytes); }
    await writeFile(path, JSON.stringify(saved)); runtime = await startIsolatedDevelopmentGateway(options);
  } finally { await runtime?.close(); await rm(directory, { recursive: true, force: true }); }
});
