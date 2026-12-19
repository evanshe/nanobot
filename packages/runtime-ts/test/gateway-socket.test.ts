import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { startGatewayHttp } from '@nanobot/runtime';

test('real socket upgrade consumes only one-use credentials and ready carries independent identity', async () => {
  const gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release' });
  const base = gateway.url.replace('http:', 'ws:');
  async function issue(path = '/webui/bootstrap') { return (await fetch(gateway.url + path, { headers: { Authorization: 'Bearer synthetic' } })).json(); }
  async function denied(url: string, status = 401) {
    const socket = new WebSocket(url); socket.on('error', () => {});
    const [, response] = await once(socket, 'unexpected-response'); assert.equal(response.statusCode, status); response.resume(); socket.terminate();
  }
  let stopped = false;
  try {
    const bootstrap = await issue();
    for (const token of ['', 'wrong', 'synthetic', bootstrap.api_token]) await denied(`${base}/ws?token=${token}`);
    await denied(`${base}/ws?token=${bootstrap.token}&token=wrong`);
    for (const query of ['terminal_protocol=1', 'terminal_protocol=2', 'terminal_protocol=1&terminal_instance=stale', `terminal_protocol=1&terminal_protocol=1&terminal_instance=${gateway.identity.gatewayId}`, `terminal_protocol=1&terminal_instance=${gateway.identity.gatewayId}&terminal_instance=stale`]) await denied(`${base}/ws?token=${bootstrap.token}&${query}`, 409);
    const socket = new WebSocket(`${base}/ws?token=${bootstrap.token}&client_id=synthetic-client&terminal_protocol=1&terminal_instance=${gateway.identity.gatewayId}`);
    const frame = once(socket, 'message'); await once(socket, 'open');
    const [data] = await frame, ready = JSON.parse(data.toString());
    assert.equal(ready.event, 'ready'); assert.equal(ready.client_id, 'synthetic-client'); assert.match(ready.chat_id, /^[a-f0-9-]{36}$/);
    assert.deepEqual(ready.terminal, gateway.identity); assert.deepEqual(ready.terminal.webui.capabilities, []);
    await denied(`${base}/ws?token=${bootstrap.token}`);
    let next = once(socket, 'message'); socket.send('broken'); assert.equal(JSON.parse((await next)[0].toString()).detail, 'invalid JSON envelope');
    next = once(socket, 'message'); socket.send(JSON.stringify({ type: 'webui_request', request_id: 'synthetic', action: 'delete_session' }));
    assert.equal(JSON.parse((await next)[0].toString()).detail, 'gateway action is not implemented');
    const closed = once(socket, 'close'); await gateway.close(); stopped = true; await closed;
    assert.equal(gateway.credentials.checkApi(bootstrap.api_token), false);
  } finally { if (!stopped) await gateway.close(); }
});

test('client audience connects; binary and oversized input close without executing actions', async () => {
  const gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release' });
  try {
    for (const oversized of [false, true]) {
      const issued = await (await fetch(gateway.url + '/auth/token', { headers: { Authorization: 'Bearer synthetic' } })).json();
      const socket = new WebSocket(`${gateway.url.replace('http:', 'ws:')}/ws?token=${issued.token}`); socket.on('error', () => {});
      await once(socket, 'message');
      const closed = once(socket, 'close'); socket.send(oversized ? 'x'.repeat(1024 * 1024 + 1) : Buffer.from('binary'));
      assert.equal((await closed)[0], oversized ? 1009 : 1003);
    }
  } finally { await gateway.close(); }
});
