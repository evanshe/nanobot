import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';
import { GatewayReads, HistoryFact, openSessionStore, startGatewayHttp } from '@nanobot/runtime';
import { GatewayAttachments } from '../src/gateway/attachments.ts';
import { GatewayMedia } from '../src/gateway/media.ts';
async function connect(url: string) {
  const bootstrap = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(); const socket = new WebSocket(`${url.replace('http:', 'ws:')}/ws?token=${bootstrap.token}`), [data] = await once(socket, 'message'); return { socket, bootstrap, ready: JSON.parse(data.toString()) };
}
test('durable raster media binds live upload ownership, signed scope/expiry and SQLite generation across reopen', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-media-')), workspace = join(directory, 'workspace'), otherWorkspace = join(directory, 'other'); await mkdir(workspace); await mkdir(otherWorkspace);
  const defaults = { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }, mediaRoot = join(directory, 'media'); let now = 0;
  let store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') });
  let media = await GatewayMedia.create(mediaRoot, store.state, defaults, { now: () => now, ttlSeconds: 10 });
  const uploads = await GatewayAttachments.create(join(directory, 'staging'));
  let gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', attachments: uploads, media, reads: new GatewayReads(store.state, defaults, media) });
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+N1kAAAAASUVORK5CYII=', 'base64'), key = 'websocket:synthetic';
  try {
    const a = await connect(gateway.url), b = await connect(gateway.url), session = await store.state.get(key); session.metadata.workspace_scope = { project_path: workspace, access_mode: 'restricted' }; await store.state.prepareInput(session);
    const response = await fetch(gateway.url + '/api/attachments', { method: 'POST', headers: { Authorization: `Bearer ${a.ready.upload.token}`, 'Content-Type': 'image/png', 'X-Attachment-Name': 'synthetic.png' }, body: bytes }); assert.equal(response.status, 201); const uploaded = await response.json();
    await assert.rejects(async () => media.adoptUpload(uploads, b.ready.upload.token, [uploaded.reference], key, session.generation), /Invalid attachment reference/);
    const adopted = await media.adoptUpload(uploads, a.ready.upload.token, [uploaded.reference], key, session.generation); assert.equal(adopted.length, 1); assert.deepEqual(await readFile(adopted[0].path), bytes); assert.throws(() => uploads.inspectUpload(a.ready.upload.token, [uploaded.reference]), /Invalid attachment reference/);
    const badUpload = await (await fetch(gateway.url + '/api/attachments', { method: 'POST', headers: { Authorization: `Bearer ${a.ready.upload.token}`, 'Content-Type': 'image/png' }, body: '<html>synthetic</html>' })).json();
    await assert.rejects(media.adoptUpload(uploads, a.ready.upload.token, [badUpload.reference], key, session.generation), /MIME does not match/); assert.equal(uploads.inspectUpload(a.ready.upload.token, [badUpload.reference]).length, 1);
    await store.state.appendHistory(key, [new HistoryFact('input', { text: 'synthetic raster input', input_id: 'user:media', media_paths: [adopted[0].path] }, { turnId: 'media', phase: 'user', sequence: 1 }), new HistoryFact('answer', { text: 'synthetic answer' }, { turnId: 'media', phase: 'answer', sequence: 2 }), new HistoryFact('completion', { outcome: 'completed' }, { turnId: 'media', phase: 'complete', sequence: 3 })], session.generation);
    const path = `/api/sessions/${encodeURIComponent(key)}/webui-thread`, headers = { Authorization: `Bearer ${a.bootstrap.api_token}` }, history = await (await fetch(gateway.url + path, { headers })).json();
    let url = history.events[0].media_urls[0].url; assert.equal(history.events[0].media_urls[0].mime, 'image/png'); assert.doesNotMatch(JSON.stringify(history), /\.bin|_ts_gateway_media|media_paths/);
    const encoded = url.split('/').at(-1); assert.doesNotMatch(Buffer.from(encoded, 'base64url').toString(), /project_path|\.bin|\/workspace/);
    let image = await fetch(gateway.url + url); assert.equal(image.status, 200); assert.equal(image.headers.get('content-type'), 'image/png'); assert.equal(image.headers.get('x-content-type-options'), 'nosniff'); assert.equal(image.headers.get('content-security-policy'), "default-src 'none'; sandbox"); assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes);
    const parts = url.split('/'); parts[3] = (parts[3][0] === 'A' ? 'B' : 'A') + parts[3].slice(1); const tampered = parts.join('/'); assert.equal((await fetch(gateway.url + tampered)).status, 403);
    now = 11; assert.equal((await fetch(gateway.url + url)).status, 403); url = (await (await fetch(gateway.url + path, { headers })).json()).events[0].media_urls[0].url;
    await store.state.mutateMetadata(key, metadata => { metadata.workspace_scope = { project_path: otherWorkspace, access_mode: 'restricted' }; }); assert.equal((await fetch(gateway.url + url)).status, 403);
    await store.state.mutateMetadata(key, metadata => { metadata.workspace_scope = { project_path: workspace, access_mode: 'restricted' }; });
    const aClosed = once(a.socket, 'close'); a.socket.close(); await aClosed; image = await fetch(gateway.url + url); assert.equal(image.status, 200); await image.arrayBuffer();
    const oldUrl = url, oldApi = a.bootstrap.api_token; await gateway.close(); await store.close(); assert.deepEqual(await readdir(join(mediaRoot, '.pending-media')), []);
    const orphan = '22222222-2222-2222-2222-222222222222', committedId = basename(adopted[0].path, '.bin');
    await writeFile(join(mediaRoot, orphan + '.bin'), bytes); await writeFile(join(mediaRoot, '.pending-media', orphan + '.json'), JSON.stringify({ key, generation: session.generation })); await writeFile(join(mediaRoot, '.pending-media', committedId + '.json'), JSON.stringify({ key, generation: session.generation })); await writeFile(join(mediaRoot, 'unrelated.txt'), 'synthetic canary');
    store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }); media = await GatewayMedia.create(mediaRoot, store.state, defaults, { now: () => now, ttlSeconds: 10 }); gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', media, reads: new GatewayReads(store.state, defaults, media) });
    assert.equal(await readFile(join(mediaRoot, 'unrelated.txt'), 'utf8'), 'synthetic canary'); assert.deepEqual(await readdir(join(mediaRoot, '.pending-media')), []); assert.equal((await readdir(mediaRoot)).includes(orphan + '.bin'), false);
    assert.equal((await fetch(gateway.url + oldUrl)).status, 403); assert.equal((await fetch(gateway.url + path, { headers: { Authorization: `Bearer ${oldApi}` } })).status, 401);
    const fresh = await connect(gateway.url), reopened = await (await fetch(gateway.url + path, { headers: { Authorization: `Bearer ${fresh.bootstrap.api_token}` } })).json(); url = reopened.events[0].media_urls[0].url; assert.equal(reopened.events[0].text, 'synthetic raster input'); image = await fetch(gateway.url + url); assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes);
    await store.state.reset(key); assert.equal((await fetch(gateway.url + url)).status, 403);
  } finally { await gateway.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
