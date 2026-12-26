import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, symlink, link, unlink, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ContextBuilder } from '../src/agent/context.ts';
import { GatewayPathAuthority } from '../src/gateway/path-authority.ts';
import { validateGatewayIsolation } from '../src/gateway/isolation.ts';
import { GatewayReadError } from '../src/gateway/reads.ts';
test('isolated project authority protects source, host files, copied credentials and pinned root identities', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-project-authority-')), source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') }, projects = join(directory, 'pilot-projects'), host = join(directory, 'outside-pilot'); for (const path of [...Object.values(source), ...Object.values(target), projects, host, join(target.configRoot, 'media')]) await mkdir(path, { recursive: true });
  try {
    const secret = join(host, 'credentials.md'), sourceFile = join(source.configRoot, 'config.json'), ownFile = join(projects, 'own.md'); await writeFile(secret, 'SYNTHETIC HOST CREDENTIAL CANARY'); await writeFile(sourceFile, 'SYNTHETIC SOURCE CANARY'); await writeFile(ownFile, 'synthetic isolated project'); await writeFile(join(target.configRoot, 'config.json'), 'synthetic pilot config');
    const isolation = await validateGatewayIsolation(source, target), paths = await GatewayPathAuthority.create(isolation, [projects]); await paths.project(projects); await paths.read(ownFile); await paths.read(join(target.workspaceRoot, 'not-yet-created.md'));
    for (const path of [host, source.workspaceRoot, directory, target.configRoot, target.stateRoot]) await assert.rejects(paths.project(path), GatewayReadError);
    for (const path of [secret, sourceFile, join(target.configRoot, 'config.json'), join(target.stateRoot, 'sessions.sqlite3')]) await assert.rejects(paths.read(path), GatewayReadError);
    await paths.command('/usr/bin/true'); await assert.rejects(paths.read('/usr/bin/true'), GatewayReadError); for (const path of [secret, sourceFile, join(target.configRoot, 'config.json')]) await assert.rejects(paths.command(path), GatewayReadError);
    const alias = join(projects, 'source.md'); await symlink(sourceFile, alias); await assert.rejects(paths.read(alias), GatewayReadError); await unlink(alias); await link(secret, alias); await assert.rejects(paths.read(alias), /shared file identity/); await unlink(alias);
    const media = join(target.configRoot, 'media', 'own.png'); await writeFile(media, 'synthetic media'); await paths.read(media); await unlink(media); await symlink(secret, media); await assert.rejects(paths.read(media), GatewayReadError); await unlink(media);
    const context = new ContextBuilder(target.workspaceRoot, { environment: {}, builtinSkillsDirectory: resolve('packages/runtime-ts/resources/skills'), authorizeRead: path => paths.read(path) }); await symlink(secret, join(projects, 'AGENTS.md')); await assert.rejects(context.buildSystemPrompt({ projectWorkspace: projects }), GatewayReadError); await unlink(join(projects, 'AGENTS.md'));
    await mkdir(join(target.workspaceRoot, 'skills', 'canary'), { recursive: true }); await symlink(secret, join(target.workspaceRoot, 'skills', 'canary', 'SKILL.md')); await assert.rejects(context.buildSystemPrompt({ projectWorkspace: projects }), GatewayReadError); await unlink(join(target.workspaceRoot, 'skills', 'canary', 'SKILL.md'));
    await assert.rejects(context.buildUserContent('synthetic input', [secret]), GatewayReadError); await rename(projects, projects + '-moved'); await mkdir(projects); await assert.rejects(paths.project(projects), /root identity changed/); await assert.rejects(paths.read(ownFile), /root identity changed/);
    await assert.rejects(GatewayPathAuthority.create(isolation, [source.workspaceRoot]), /overlap/); await assert.rejects(GatewayPathAuthority.create(isolation, [target.configRoot]), /separate/);
    await link(secret, join(target.configRoot, 'shared.json')); await assert.rejects(validateGatewayIsolation(source, target), /shared external identity/); assert.equal(await readFile(secret, 'utf8'), 'SYNTHETIC HOST CREDENTIAL CANARY'); assert.equal(await readFile(sourceFile, 'utf8'), 'SYNTHETIC SOURCE CANARY');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
