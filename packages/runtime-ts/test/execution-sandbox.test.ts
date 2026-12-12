import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSandboxArgv, resolveSandboxLauncher, ProcessSupervisor, SandboxLauncherError } from '@nanobot/runtime';

test('sandbox launcher does not trust PATH, relative overrides or writable installations', async () => {
  await assert.rejects(resolveSandboxLauncher('bwrap', 'bwrap'), /path_not_absolute/);
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-launcher-'));
  try {
    const launcher = join(directory, 'bwrap'); await writeFile(launcher, '#!/bin/sh\nexit 0\n'); await chmod(launcher, 0o755);
    await assert.rejects(resolveSandboxLauncher('bwrap', launcher, [directory]), /agent_writable/);
    await assert.rejects(resolveSandboxLauncher('bwrap', launcher), /unprotected_installation/);
    await assert.rejects(buildSandboxArgv('true', { backend: 'invalid' as 'bwrap', workspace: directory, cwd: directory, mediaDirectory: directory }), TypeError);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('real bwrap masks host files and parent secrets, preserving explicit read/write binds', { skip: process.platform !== 'linux' ? 'Linux bwrap acceptance' : false }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-sandbox-')), ws = join(directory, 'config', 'workspace'), media = join(directory, 'media'), ro = join(directory, 'ro'), rw = join(directory, 'rw');
  const supervisor = new ProcessSupervisor();
  try {
    await Promise.all([mkdir(ws, { recursive: true }), mkdir(media), mkdir(ro), mkdir(rw)]);
    await Promise.all([writeFile(join(directory, 'config', 'secret'), 'secret'), writeFile(join(ro, 'readable'), 'read'), writeFile(join(media, 'upload'), 'media')]);
    const command = `test ! -r ../secret && test ! -r /etc/passwd && test -r '${ro}/readable' && test -r '${media}/upload' && ! touch '${ro}/denied' && ! touch '${media}/denied' && printf writable > '${rw}/created' && printf workspace > created && printf '%s' "$HOME"`;
    const argv = await buildSandboxArgv(command, { backend: 'bwrap', workspace: ws, cwd: '/', mediaDirectory: media, readOnlyBinds: [ro, directory], writableBinds: [rw] });
    assert.ok(!argv.includes(directory), 'an ancestor bind must not uncover config');
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const reference = spawnSync(process.env.NANOBOT_TEST_PYTHON ?? `${root}.venv/bin/python`, [fileURLToPath(new URL('./sandbox-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root }, input: JSON.stringify({ backend: 'bwrap', command, workspace: ws, cwd: '/', media, ro: [ro, directory], rw: [rw] }), encoding: 'utf8' });
    assert.equal(reference.status, 0, reference.stderr); assert.deepEqual(argv.filter(arg => arg !== '--unshare-pid'), JSON.parse(reference.stdout));
    assert.ok(argv.includes('--unshare-pid'), 'PID namespace owns descendants that create a new session');
    const result = await supervisor.run(argv, { cwd: ws, timeoutMs: 3000 });
    assert.equal(result.code, 0, result.stderr.toString()); assert.equal(result.stdout.toString(), ws);
    assert.equal(await readFile(join(ws, 'created'), 'utf8'), 'workspace'); assert.equal(await readFile(join(rw, 'created'), 'utf8'), 'writable');
    const failure = await buildSandboxArgv('printf forbidden > should-not-exist', { backend: 'bwrap', launcher: '/usr/bin/false', workspace: ws, cwd: ws, mediaDirectory: media });
    assert.notEqual((await supervisor.run(failure, { cwd: ws })).code, 0);
    await assert.rejects(readFile(join(ws, 'should-not-exist')), { code: 'ENOENT' });
  } finally { await supervisor.close(); await rm(directory, { recursive: true, force: true }); }
});

test('bwrap PID namespace drains descendants on cancellation, root exit and owner close', { skip: process.platform !== 'linux' ? 'Linux PID namespace acceptance' : false, timeout: 5000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-sandbox-life-')), ws = join(directory, 'workspace'), media = join(directory, 'media');
  await Promise.all([mkdir(ws), mkdir(media)]);
  try {
    for (const mode of ['abort', 'exit', 'close']) {
      const supervisor = new ProcessSupervisor(), controller = new AbortController();
      const command = `(sleep 0.3; printf leaked > '${join(ws, mode)}') & ${mode === 'exit' ? 'exit 0' : 'wait'}`;
      const argv = await buildSandboxArgv(command, { backend: 'bwrap', workspace: ws, cwd: ws, mediaDirectory: media });
      const work = supervisor.run(argv, { cwd: ws, signal: controller.signal });
      if (mode !== 'exit') await new Promise(resolve => setTimeout(resolve, 40));
      if (mode === 'abort') controller.abort(new Error('cancel sandbox'));
      if (mode === 'close') await supervisor.close();
      if (mode === 'exit') assert.equal((await work).code, 0);
      else await assert.rejects(work, mode === 'abort' ? /cancel sandbox/ : /closed/);
      await supervisor.close();
    }
    await new Promise(resolve => setTimeout(resolve, 350));
    for (const mode of ['abort', 'exit', 'close']) await assert.rejects(readFile(join(ws, mode)), { code: 'ENOENT' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
