import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink, link, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validateGatewayIsolation } from '../src/gateway/isolation.ts';
test('read-only opt-in roots reject canonical overlap, nested aliases and shared file identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-isolation-')), source = { configRoot: join(directory, 'source'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'target'), stateRoot: join(directory, 'target-state'), workspaceRoot: join(directory, 'target-workspace') };
  try {
    for (const path of [...Object.values(source), ...Object.values(target)]) await mkdir(path);
    await writeFile(join(source.configRoot, 'config.json'), 'synthetic source canary');
    const valid = await validateGatewayIsolation(source, target); assert.deepEqual(valid.source, source); assert.deepEqual(valid.target, target);
    for (const roots of [{ ...target, workspaceRoot: source.workspaceRoot }, { ...target, configRoot: directory }, { ...target, stateRoot: join(source.stateRoot, 'child') }, { ...target, stateRoot: join(target.workspaceRoot, 'state') }]) await assert.rejects(validateGatewayIsolation(source, roots), /overlap|outside/);
    const alias = join(directory, 'source-alias'); await symlink(source.workspaceRoot, alias); await assert.rejects(validateGatewayIsolation(source, { ...target, workspaceRoot: alias }), /overlap/);
    await symlink(source.configRoot, join(target.workspaceRoot, 'borrowed')); await assert.rejects(validateGatewayIsolation(source, target), /isolation/); await rm(join(target.workspaceRoot, 'borrowed'));
    await link(join(source.configRoot, 'config.json'), join(target.configRoot, 'linked.json')); await assert.rejects(validateGatewayIsolation(source, target), /aliases source/); await rm(join(target.configRoot, 'linked.json'));
    const external = join(directory, 'external'); await mkdir(external); await symlink(external, join(target.workspaceRoot, 'external')); await assert.rejects(validateGatewayIsolation(source, target), /escapes isolation/); await rm(join(target.workspaceRoot, 'external'));
    await symlink(target.workspaceRoot, join(source.workspaceRoot, 'shared')); await assert.rejects(validateGatewayIsolation(source, target), /source alias/); await rm(join(source.workspaceRoot, 'shared'));
    await assert.rejects(validateGatewayIsolation(source, { ...target, configRoot: 'relative' }), /absolute/); await assert.rejects(validateGatewayIsolation(source, target, { maximumEntries: 1 }), /capacity/);
    assert.equal(await readFile(join(source.configRoot, 'config.json'), 'utf8'), 'synthetic source canary'); assert.deepEqual(await readdir(target.configRoot), []);
    const future = { configRoot: join(directory, 'source-copy'), stateRoot: join(directory, 'new-state'), workspaceRoot: join(directory, 'new-workspace') }; assert.deepEqual((await validateGatewayIsolation(source, future)).target, future); assert.equal((await readdir(directory)).includes('source-copy'), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
