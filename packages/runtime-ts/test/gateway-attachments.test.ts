import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';
import { startGatewayHttp } from '@nanobot/runtime';
import { GatewayAttachments } from '../src/gateway/attachments.ts';
async function connect(url: string) {
  const issued = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json();
  const socket = new WebSocket(`${url.replace('http:', 'ws:')}/ws?token=${issued.token}`), [frame] = await once(socket, 'message');
  return { socket, issued, ready: JSON.parse(frame.toString()) };
}
test('real binary ingress is connection-owned, bounded and revoked; restart cleans only journaled staging', { timeout: 10000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-ts-attachments-')); let now = 0;
  const attachments = await GatewayAttachments.create(root, { now: () => now, ttlSeconds: 10, idleTimeoutMs: 50, totalTimeoutMs: 500 }), gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', attachments }); let closed = false;
  try {
    const a = await connect(gateway.url), b = await connect(gateway.url), cap = a.ready.upload.token, other = b.ready.upload.token;
    assert.equal(a.ready.upload.path, '/api/attachments'); assert.deepEqual(gateway.identity.webui.capabilities, []);
    const upload = (token: string, body = 'synthetic text', mime = 'text/plain') => fetch(gateway.url + '/api/attachments', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': mime, 'X-Attachment-Name': encodeURIComponent('../../synthetic.txt') }, body });
    for (const token of ['wrong', 'synthetic', a.issued.api_token, a.issued.token]) assert.equal((await upload(token)).status, 401);
    assert.equal((await upload(cap, 'bad', 'application/javascript')).status, 400);
    const accepted = await upload(cap); assert.equal(accepted.status, 201); assert.equal(accepted.headers.get('cache-control'), 'no-store'); const value = await accepted.json(); assert.match(value.reference, /^attachment_[a-f0-9]{48}$/); assert.deepEqual(Object.keys(value), ['reference']);
    const [entry] = attachments.inspectUpload(cap, [value.reference]); assert.equal(entry.name, 'synthetic.txt'); assert.equal(await readFile(entry.path, 'utf8'), 'synthetic text');
    assert.throws(() => attachments.inspectUpload(other, [value.reference]), /Invalid attachment reference/); assert.throws(() => attachments.inspectUpload(cap, [value.reference, value.reference]), /Duplicate attachment reference/);
    for (let index = 0; index < 3; index++) assert.equal((await upload(cap)).status, 201); assert.equal((await upload(cap)).status, 400);
    let continued = false;
    const status = await new Promise<number>((resolve, reject) => {
      const call = request(gateway.url + '/api/attachments', { method: 'POST', headers: { Authorization: 'Bearer wrong', 'Content-Length': '7000000', 'Content-Type': 'text/plain', Expect: '100-continue' } }, response => { response.resume(); resolve(response.statusCode!); }); call.on('continue', () => { continued = true; }); call.on('error', reject); call.flushHeaders();
    }); assert.equal(status, 401); assert.equal(continued, false);
    now = 11; assert.throws(() => attachments.inspectUpload(cap, [value.reference]), /Invalid attachment reference/);
    const aClosed = once(a.socket, 'close'); a.socket.close(); await aClosed; assert.equal((await upload(cap)).status, 401);
    const stalled = new Promise<void>(resolve => {
      const call = request(gateway.url + '/api/attachments', { method: 'POST', headers: { Authorization: `Bearer ${other}`, 'Content-Length': '10', 'Content-Type': 'text/plain' } }, response => { response.resume(); response.once('end', resolve); }); call.once('error', () => resolve()); call.write('x');
    }); await stalled;
    let active!: ReturnType<typeof request>; let finishActive!: () => void;
    const activeSettled = new Promise<void>(resolve => { finishActive = resolve; });
    await new Promise<void>((resolve, reject) => {
      active = request(gateway.url + '/api/attachments', { method: 'POST', headers: { Authorization: `Bearer ${other}`, 'Content-Length': '10', 'Content-Type': 'text/plain', Expect: '100-continue' } }, response => { response.resume(); response.once('end', finishActive); }); active.once('continue', () => { active.write('x'); resolve(); }); active.once('error', error => { finishActive(); reject(error); }); active.flushHeaders();
    });
    await gateway.close(); await activeSettled; closed = true; assert.deepEqual(await readdir(root), ['.pending-attachments']); assert.deepEqual(await readdir(join(root, '.pending-attachments')), []);
    const orphan = '11111111-1111-1111-1111-111111111111.upload'; await writeFile(join(root, orphan), 'synthetic interrupted body'); await writeFile(join(root, '.pending-attachments', orphan), ''); await writeFile(join(root, 'unrelated.txt'), 'synthetic canary');
    const restarted = await GatewayAttachments.create(root); assert.equal(await readFile(join(root, 'unrelated.txt'), 'utf8'), 'synthetic canary'); assert.deepEqual(await readdir(join(root, '.pending-attachments')), []); assert.deepEqual((await readdir(root)).sort(), ['.pending-attachments', 'unrelated.txt']); await restarted.close();
  } finally { if (!closed) await gateway.close(); await rm(root, { recursive: true, force: true }); }
});
