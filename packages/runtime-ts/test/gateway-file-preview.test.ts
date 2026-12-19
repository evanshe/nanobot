import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, open, symlink, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openSessionStore } from '@nanobot/runtime';
import { syntheticPixelPng } from './fixtures/pixel.ts';
import { GatewayFilePreviews } from '../src/gateway/file-preview.ts';
import { startGatewayHttp } from '../src/gateway/http.ts';
import { buildWorkspaceScope } from '../src/security/workspace.ts';
import { ReadableFile } from '../src/execution/file-handles.ts';
import { GatewayReadError } from '../src/gateway/reads.ts';
test('authenticated source/raster preview, path metadata and probes match Python within a durable session ceiling', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-file-preview-')), workspace = join(directory, 'workspace'), project = join(workspace, 'project'), media = join(directory, 'media'), outside = join(directory, 'outside.txt'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(project, { recursive: true }); await mkdir(media);
  const text = 'const value = "synthetic 合成😀";\r\n<script>synthetic source only</script>\n', pixel = syntheticPixelPng;
  for (const [name, content] of [['source.ts', text], ['space file.md', '# synthetic'], ['unicode-😀.txt', 'synthetic unicode'], ['Dockerfile', 'FROM synthetic'], ['.env', 'SYNTH=1'], ['unknown.xyz', 'synthetic'], ['unknown.constructor', 'synthetic'], ['proto.__proto__', 'synthetic'], ['safe.svg', '<svg><script>synthetic source only</script></svg>'], ['�.txt', 'synthetic replacement'], ['outside.txt', 'synthetic parent']] as const) await writeFile(join(project, name), content);
  await writeFile(outside, 'SYNTHETIC_OUTSIDE_PRIVATE'); await writeFile(join(project, 'binary.bin'), Buffer.from([1, 2, 0, 3])); await writeFile(join(project, 'broken.txt'), Buffer.from([239, 187, 191, 240, 159, 152])); await writeFile(join(project, 'truncated.txt'), Buffer.concat([Buffer.alloc(384 * 1024 - 1, 'a'), Buffer.from('😀tail')]));
  await writeFile(join(project, 'pixel.png'), pixel); await writeFile(join(media, 'pixel.png'), pixel); await writeFile(join(project, 'synthetic.jpg'), Buffer.from([255, 216, 255, 1])); await writeFile(join(project, 'synthetic.gif'), 'GIF89asynthetic'); await writeFile(join(project, 'synthetic.webp'), Buffer.concat([Buffer.from('RIFF1234WEBP'), Buffer.from('synthetic')]));
  const large = await open(join(project, 'large.png'), 'w'); await large.write(pixel); await large.truncate(8 * 1024 * 1024 + 1); await large.close(); await symlink(join(project, 'source.ts'), join(project, 'linked.ts')); await symlink(outside, join(project, 'escape.txt')); const fifo = spawnSync('mkfifo', [join(project, 'pipe')]); assert.equal(fifo.status, 0);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), defaults = { defaultWorkspace: workspace, defaultRestrictToWorkspace: true, environment: {} }, previews = new GatewayFilePreviews(store.state, defaults, { mediaDirectory: media }), session = await store.state.get('websocket:preview'); session.metadata.workspace_scope = { project_path: project, access_mode: 'restricted' }; await store.state.prepareInput(session);
  const gateway = await startGatewayHttp({ secret: 'synthetic', version: '0.4.2', previews }), cases: Record<string, string>[] = [
    ...['source.ts', 'source.ts:12:3?synthetic#fragment', 'space%20file.md', 'unicode-😀.txt', pathToFileURL(join(project, 'space file.md')).href, '%FF.txt', 'Dockerfile', '.env', 'unknown.xyz', 'unknown.constructor', 'proto.__proto__', 'safe.svg', 'broken.txt', 'truncated.txt', 'pixel.png', 'synthetic.jpg', 'synthetic.gif', 'synthetic.webp', join(media, 'pixel.png'), 'linked.ts', 'binary.bin', 'large.png', 'escape.txt', outside, '../outside.txt', 'missing', 'pipe', '.', '', 'x'.repeat(4097)].map(path => ({ path })),
    ...['source.ts', 'truncated.txt', 'binary.bin', 'large.png', 'escape.txt', 'missing', 'pipe', ''].map(path => ({ path, probe: '1' })),
    ...['source.ts', 'binary.bin', join(media, 'pixel.png'), 'escape.txt', 'missing'].map(path => ({ path, metadata: '1' })), { path: 'missing', probe: '1', metadata: '1' },
  ];
  try {
    const issued = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(), headers = { Authorization: `Bearer ${issued.api_token}` }, path = gateway.url + '/api/sessions/websocket%3Apreview/file-preview';
    assert.equal((await fetch(path + '?path=source.ts')).status, 401); assert.equal((await fetch(path, { headers: { Authorization: 'Bearer synthetic' } })).status, 401); assert.equal((await fetch(path, { headers: { Authorization: `Bearer ${issued.token}` } })).status, 401); assert.equal((await fetch(path, { method: 'POST', headers })).status, 405);
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-file-preview-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ workspace: project, media, cases })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const expected = JSON.parse(output);
    for (const [index, query] of cases.entries()) { const response = await fetch(path + '?' + new URLSearchParams(query), { headers }); assert.equal(response.headers.get('cache-control'), 'no-store'); assert.equal(response.headers.get('x-content-type-options'), 'nosniff'); assert.deepEqual({ status: response.status, value: await response.json() }, expected[index], JSON.stringify(query)); }
    t.diagnostic(`${cases.length} actual Python preview variants compared`);
    const missing = await fetch(gateway.url + '/api/sessions/websocket%3Amissing/file-preview?path=source.ts&probe=1', { headers }); assert.equal(missing.status, 404); assert.equal((await store.state.listSessions()).length, 1);
    await store.state.mutateMetadata('websocket:preview', metadata => { metadata.workspace_scope = { project_path: directory, access_mode: 'full' }; }); assert.equal((await fetch(path + '?path=outside.txt', { headers })).status, 403);
    await store.state.mutateMetadata('websocket:preview', metadata => { metadata.session_type = 'subagent'; }); assert.equal((await fetch(path + '?path=outside.txt&probe=1', { headers })).status, 404);
  } finally { await gateway.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('preview close retains and cancels owned reads until every opened descriptor closes', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-preview-close-')), workspace = join(directory, 'workspace'); await mkdir(workspace); await writeFile(join(workspace, 'source.txt'), 'synthetic private source'); const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), previews = new GatewayFilePreviews(store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }), scope = await buildWorkspaceScope(workspace, 'restricted');
  const original = ReadableFile.prototype.withOpen, handles: FileHandle[] = []; let release!: () => void, reached!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }), opened = new Promise<void>(resolve => { reached = resolve; });
  ReadableFile.prototype.withOpen = function<T>(operation: (handle: FileHandle, size: number) => Promise<T>): Promise<T> { return original.call(this, async (handle, size) => { handles.push(handle); if (handles.length === 8) reached(); await gate; return operation(handle, size); }) as Promise<T>; };
  try {
    const pending = Array.from({ length: 8 }, () => previews.forScope(scope, new URLSearchParams({ path: 'source.txt' })).then(value => value, error => error)); await opened; await assert.rejects(previews.forScope(scope, new URLSearchParams({ path: 'source.txt' })), error => error instanceof GatewayReadError && error.status === 503);
    let done = false; const closing = previews.close().then(() => { done = true; }); await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false); release(); const results = await Promise.all(pending); await closing; assert.ok(results.every(error => error instanceof Error && error.name === 'AbortError')); for (const handle of handles) await assert.rejects(handle.stat(), error => (error as NodeJS.ErrnoException).code === 'EBADF'); await assert.rejects(previews.forScope(scope, new URLSearchParams({ path: 'source.txt' })), /closing/);
  } finally { release(); ReadableFile.prototype.withOpen = original; await previews.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
