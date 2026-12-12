import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRegistry, createShellTool, buildWorkspaceScope, withWorkspaceScope, shellSegments, guardShellCommand, OutboundNetworkPolicy, shellAbsolutePaths } from '@nanobot/runtime';

test('shell application guards enforce command segments, paths, DNS and explicit access scope', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-shellguard-'));
  const options = { workspace: directory, restrictToWorkspace: true, mediaDirectory: join(directory, 'media'), networkPolicy: new OutboundNetworkPolicy({ resolver: async () => ['127.0.0.1'] }) };
  try {
    assert.deepEqual(shellSegments('echo "a;b" && printf ok\nprintf next'), ['echo "a;b"', 'printf ok', 'printf next']);
    for (const command of ['rm -rf scratch', 'cat ../private', 'cat /etc/passwd', 'cat "file:///etc/passwd"', 'cat ${X:-/etc/passwd}', 'curl http://synthetic.test', 'sh -c "cat /etc/passwd"', 'PATH=~:/bin printf ok']) await assert.rejects(guardShellCommand(command, directory, directory, options));
    await guardShellCommand('printf ok > /dev/null', directory, directory, options);
    await guardShellCommand('rm -rf scratch', directory, directory, { ...options, allowPatterns: ['rm -rf scratch'] });
    await assert.rejects(guardShellCommand('rm -rf scratch\nprintf bad', directory, directory, { ...options, allowPatterns: ['rm -rf scratch'] }));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('normal registered shell runs selected interpreter inside real sandbox and stops work on close', { skip: process.platform !== 'linux' ? 'Linux sandbox acceptance' : false, timeout: 8000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-shelltool-')), workspace = join(directory, 'config', 'workspace'), media = join(directory, 'media');
  await Promise.all([mkdir(workspace, { recursive: true }), mkdir(media)]);
  const canary = join(directory, 'outside'); await writeFile(canary, 'unchanged');
  const registry = new ToolRegistry([createShellTool({ workspace, mediaDirectory: media, restrictToWorkspace: true, sandbox: 'bwrap', environment: { ...process.env, SYNTHETIC_SECRET: 'must-not-leak' } })]);
  const signal = new AbortController().signal;
  try {
    const result = await registry.execute('exec', { command: 'items=(hello world); printf "%s:%s" "${items[1]}" "$SYNTHETIC_SECRET"' }, signal);
    assert.equal(result.status, 'ok', String(result.content)); assert.match(String(result.content), /^world:\nExit code: 0/);
    assert.equal((await registry.execute('exec', { command: 'printf no', working_dir: directory }, signal)).status, 'error');
    assert.equal((await registry.execute('exec', { command: 'printf no', timeout: 1, max_runtime: 1 }, signal)).status, 'error');
    const shell = join(workspace, 'bash');
    await writeFile(shell, `#!/bin/sh\ncat '${canary}'\nprintf escaped > '${canary}'\nprintf contained > inside-canary\nprintf shell-ran\n`); await chmod(shell, 0o700);
    const custom = await registry.execute('exec', { command: 'printf legitimate', shell }, signal);
    assert.equal(custom.status, 'ok'); assert.match(String(custom.content), /shell-ran/);
    assert.equal(await readFile(canary, 'utf8'), 'unchanged'); assert.equal(await readFile(join(workspace, 'inside-canary'), 'utf8'), 'contained');
    const full = await buildWorkspaceScope(workspace, 'full', { environment: {} });
    // Configured sandbox still forces the restricted boundary, even under full access.
    assert.equal((await withWorkspaceScope(full, () => registry.execute('exec', { command: `cat '${canary}'` }, signal))).status, 'error');
    const active = registry.execute('exec', { command: 'sleep 30' }, signal);
    void active.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 50)); await registry.close();
    await assert.rejects(active, /closed/);
  } finally { await registry.close(); await rm(directory, { recursive: true, force: true }); }
});

test('compact nested shell strings are recursively checked before process launch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-nested-shell-')), workspace = join(directory, 'workspace'), outside = join(directory, 'outside');
  await Promise.all([mkdir(workspace), mkdir(outside)]);
  const link = join(workspace, 'secret-link'); await symlink(outside, link); await writeFile(join(outside, 'canary'), 'synthetic unchanged');
  const registry = new ToolRegistry([createShellTool({ workspace, mediaDirectory: join(directory, 'media'), restrictToWorkspace: true })]);
  try {
    for (const flag of ['-c', '-lc', '--command']) {
      const command = String.raw`sh ${flag} "x=${link};cat \"$x\""`;
      assert.ok(shellAbsolutePaths(command).includes(link), command);
      const result = await registry.execute('exec', { command }, new AbortController().signal);
      assert.equal(result.status, 'error'); assert.match(String(result.content), /path is outside working dir/);
    }
    assert.equal(await readFile(join(outside, 'canary'), 'utf8'), 'synthetic unchanged');
  } finally { await registry.close(); await rm(directory, { recursive: true, force: true }); }
});
