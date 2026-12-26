import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, open, writeFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultWorkspaceScope } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { GatewayReadError } from '../src/gateway/reads.ts';
import { GatewayLocalAttachments } from '../src/gateway/local-attachments.ts';
import catalog from '../src/gateway/local-attachment-mimes.json' with { type: 'json' };
test('local attachment inspection matches Python formats and scoped metadata without upload byte budgets or body copying', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-local-inspect-')), workspace = join(directory, 'workspace'), outside = join(directory, 'outside'), media = join(directory, 'media'); await mkdir(workspace); await mkdir(outside); await mkdir(media);
  const owner = new GatewayLocalAttachments({ home: directory, mediaDirectory: media }), peer = {}, scope = await defaultWorkspaceScope(workspace, true, { environment: {} }), paths: string[] = [];
  try {
    for (const suffix of new Set([...Object.keys(catalog.types), ...Object.keys(catalog.overrides)])) { const path = join(workspace, 'synthetic' + suffix); await writeFile(path, 'synthetic metadata fixture'); paths.push(path); }
    for (const suffix of ['.txt.gz', '.txt.Z', '.txt.GZ', '.UNKNOWN', '.pdf?literal', '.JSON']) { const path = join(workspace, 'literal%20unicode-雪' + suffix); await writeFile(path, 'synthetic literal fixture'); paths.push(path); }
    await writeFile(join(workspace, 'empty.txt'), ''); await writeFile(join(outside, 'outside.md'), 'synthetic outside'); await symlink(join(outside, 'outside.md'), join(workspace, 'escape.md')); await symlink(join(workspace, 'synthetic.md'), join(workspace, 'inside.md')); const large = await open(join(workspace, 'large.txt'), 'wx'); await large.truncate(16 * 1024 * 1024); await large.close();
    paths.push(join(workspace, 'empty.txt'), workspace, join(workspace, 'absent.txt'), join(outside, 'outside.md'), join(workspace, 'escape.md'), join(workspace, 'inside.md'), join(workspace, 'large.txt'), '');
    for (const name of ['internal.md', 'internal.png', 'internal.pdf']) { const path = join(media, name); await writeFile(path, 'synthetic internal metadata'); paths.push(path); } await symlink(join(media, 'internal.md'), join(workspace, 'internal-alias.md')); await symlink(join(outside, 'outside.md'), join(media, 'escape.md')); paths.push(join(workspace, 'internal-alias.md'), join(media, 'escape.md'));
    const actual: ConfigObject[] = []; for (const path of paths) { try { const { url, ...value } = await owner.inspect(peer, null, path, async () => ({ scope, generation: null })); assert.equal(url, ''); actual.push({ status: 200, value }); } catch (error) { assert.ok(error instanceof GatewayReadError); actual.push({ status: error.status, value: { error: error.message } }); } }
    const root = fileURLToPath(new URL('../../../', import.meta.url)), reference = spawnSync(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-local-attachment-reference.py', import.meta.url))], { cwd: directory, input: JSON.stringify({ home: directory, workspace, media, paths }), encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: directory, PYTHONPATH: root } }); assert.equal(reference.status, 0, reference.stderr); assert.deepEqual(actual, JSON.parse(reference.stdout)); assert.equal(actual.find(value => (value.value as ConfigObject)?.path === join(workspace, 'large.txt'))?.status, 200);
  } finally { await owner.close(); await rm(directory, { recursive: true, force: true }); }
});

test('local URL expiry and session revocation drain a blocked body without revoking another session on the same connection', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-local-egress-')), file = join(directory, 'large.txt'), small = join(directory, 'small.txt'), large = await open(file, 'wx'); await large.truncate(64 * 1024 * 1024); await large.close(); await writeFile(small, 'synthetic other session');
  let clock = 0; const owner = new GatewayLocalAttachments({ now: () => clock, ttlSeconds: 2 }), peer = {}, scope = await defaultWorkspaceScope(directory, true, { environment: {} }); let bodyResponse: import('node:http').ServerResponse | undefined, largePath = '';
  const server = createServer((request, response) => { if (request.url === largePath) bodyResponse = response; void owner.serve((request.url ?? '').split('/').at(-1)!, response).catch(error => { if (!response.headersSent) { response.writeHead(error instanceof GatewayReadError ? error.status : 500); response.end(); } else response.destroy(); }); }); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string'); const base = `http://127.0.0.1:${address.port}`;
  try {
    const expired = await owner.inspect(peer, 'websocket:alpha', small, async () => ({ scope, generation: 'synthetic' })); const initial = await fetch(base + expired.url); assert.equal(await initial.text(), 'synthetic other session'); clock = 3; assert.equal((await fetch(base + expired.url)).status, 403);
    const growth = await owner.inspect(peer, 'websocket:growth', file, async () => ({ scope, generation: 'synthetic' })); largePath = String(growth.url); const growing = await fetch(base + growth.url); assert.equal(Number(growing.headers.get('content-length')), 64 * 1024 * 1024); assert.equal(bodyResponse?.writableFinished, false); const append = await open(file, 'a'); await append.writeFile('synthetic appended tail'); await append.close(); let received = 0; const reader = growing.body!.getReader(); while (true) { const part = await reader.read(); if (part.done) break; received += part.value.length; } assert.equal(received, 64 * 1024 * 1024); assert.equal(bodyResponse?.writableFinished, true);
    const first = await owner.inspect(peer, 'websocket:alpha', file, async () => ({ scope, generation: 'synthetic' })), other = await owner.inspect(peer, 'websocket:beta', small, async () => ({ scope, generation: 'synthetic' })); largePath = String(first.url); const pending = await fetch(base + first.url); assert.equal(pending.status, 200); assert.equal(bodyResponse?.writableFinished, false); const started = Date.now(); await owner.revokeSession('websocket:alpha'); assert.ok(Date.now() - started < 2000); assert.equal(bodyResponse?.destroyed, true); await pending.body?.cancel().catch(() => {});
    assert.equal((await fetch(base + first.url)).status, 403); assert.equal(await (await fetch(base + other.url)).text(), 'synthetic other session'); await owner.revokeOwner(peer); assert.equal((await fetch(base + other.url)).status, 403);
  } finally { await owner.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});
