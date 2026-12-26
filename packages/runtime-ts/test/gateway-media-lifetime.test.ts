import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSessionStore, startGatewayHttp } from '@nanobot/runtime';
import { newSession } from '../src/session/records.ts';
import { GatewayAttachments } from '../src/gateway/attachments.ts';
import { GatewayMedia } from '../src/gateway/media.ts';
for (const privateChat of [false, true]) test(`${privateChat ? 'private disposal' : 'ordinary reset'} drains a backpressured uploaded body while another session remains readable`, { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-media-lifetime-')), workspace = join(directory, 'workspace'); await mkdir(workspace);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'state') }), uploads = await GatewayAttachments.create(join(directory, 'staging')), media = await GatewayMedia.create(join(directory, 'media'), store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }), gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', media, attachments: uploads }), peer = {}, cap = uploads.issue(peer), key = 'websocket:large'; let authorized = true;
  try {
    let session;
    if (privateChat) { session = newSession(key); await store.state.registerTransient(session, { persist: false, logContent: false, disabledTools: [] }); media.registerPrivate(key, session.generation, () => { assert.equal(authorized, true); }); }
    else { session = await store.state.get(key); await store.state.prepareInput(session); }
    const upload = async (mime: string, body: string | Uint8Array<ArrayBuffer>) => { const response = await fetch(gateway.url + '/api/attachments', { method: 'POST', headers: { Authorization: 'Bearer ' + cap.token, 'Content-Type': mime }, body }); assert.equal(response.status, 201); return (await response.json()).reference; };
    const size = 20 * 1024 * 1024, reference = await upload('video/mp4', new Uint8Array(size).fill(65)), adopted = await media.adoptUpload(uploads, cap.token, [reference], key, session.generation), descriptors = await media.descriptors(key, session.generation, await store.state.readMetadata(key) ?? {}, [adopted[0].path]);
    const other = await store.state.get('websocket:other'); await store.state.prepareInput(other); const small = await upload('text/plain', 'synthetic other durable session'), otherMedia = await media.adoptUpload(uploads, cap.token, [small], other.key, other.generation), otherURLs = await media.descriptors(other.key, other.generation, await store.state.readMetadata(other.key) ?? {}, [otherMedia[0].path]);
    const response = await fetch(gateway.url + descriptors[0].url); assert.equal(response.status, 200); const reader = response.body!.getReader(), first = await reader.read(); let received = first.value!.length; assert.ok(received < size);
    const started = Date.now(); if (privateChat) { authorized = false; await media.revokePrivate(key); } else { await store.state.reset(key); await media.revokeSession(key); } assert.ok(Date.now() - started < 2000);
    await assert.rejects(async () => { while (true) { const part = await reader.read(); if (part.done) break; received += part.value.length; } }); assert.ok(received < size); assert.equal((await fetch(gateway.url + descriptors[0].url)).status, 403); assert.equal(await (await fetch(gateway.url + otherURLs[0].url)).text(), 'synthetic other durable session');
    if (privateChat) await assert.rejects(readFile(adopted[0].path), { code: 'ENOENT' }); else assert.equal((await readFile(adopted[0].path)).length, size);
  } finally { await gateway.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
