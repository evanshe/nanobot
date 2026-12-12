import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { GatewayCredentials, startGatewayHttp } from '@nanobot/runtime';
const secret = 'synthetic-bootstrap-secret';
async function get(url: string, token?: string) { return fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} }); }
test('real HTTP identity probe is independent of WebUI core and does not allocate credentials', async () => {
  const gateway = await startGatewayHttp({ secret, version: 'synthetic-same-release', maximumTokens: 1 });
  try {
    assert.equal((await get(`${gateway.url}/webui/terminal`)).status, 401);
    for (let count = 0; count < 3; count++) {
      const response = await fetch(`${gateway.url}/webui/terminal`, { headers: { 'X-Nanobot-Auth': secret } });
      assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), gateway.identity);
    }
    assert.equal(gateway.identity.protocolVersion, 1); assert.match(gateway.identity.gatewayId, /^[a-f0-9-]{36}$/);
    assert.deepEqual(gateway.identity.webui.capabilities, []);
    assert.equal((await get(`${gateway.url}/webui/bootstrap`, secret)).status, 200);
    assert.equal((await get(`${gateway.url}/webui/bootstrap`, secret)).status, 429);
  } finally { await gateway.close(); }
});
test('bootstrap separates owner API credentials from one-use websocket credentials and static secret', async () => {
  const gateway = await startGatewayHttp({ secret, version: 'synthetic-same-release' });
  try {
    for (const token of [undefined, 'wrong', secret]) assert.equal((await get(`${gateway.url}/api/sessions`, token)).status, 401);
    assert.equal((await get(`${gateway.url}/webui/bootstrap?token=${secret}`)).status, 401);
    const response = await get(`${gateway.url}/webui/bootstrap`, secret), bootstrap = await response.json();
    assert.equal(response.status, 200); assert.notEqual(bootstrap.token, bootstrap.api_token);
    assert.equal(bootstrap.ws_url, gateway.url.replace('http:', 'ws:') + '/ws');
    assert.equal((await get(`${gateway.url}/api/not-implemented`, bootstrap.api_token)).status, 404);
    assert.equal((await get(`${gateway.url}/api/not-implemented`, bootstrap.token)).status, 401);
    assert.equal(gateway.credentials.take(bootstrap.api_token), null);
    assert.equal(gateway.credentials.take(bootstrap.token), 'webui');
    assert.equal(gateway.credentials.take(bootstrap.token), null);
    const issued = await (await get(`${gateway.url}/auth/token`, secret)).json();
    assert.equal(issued.api_token, undefined); assert.equal(gateway.credentials.take(issued.token), 'client');
    const duplicateStatus = await new Promise<number>(resolve => {
      const call = request(`${gateway.url}/webui/bootstrap`, { headers: { Authorization: [`Bearer ${secret}`, 'Bearer wrong'] } }, result => { result.resume(); resolve(result.statusCode!); }); call.end();
    });
    assert.equal(duplicateStatus, 401);
    assert.equal((await fetch(`${gateway.url}/webui/bootstrap`, { method: 'POST', headers: { Authorization: `Bearer ${secret}` } })).status, 405);
  } finally { await gateway.close(); }
});
test('monotonic expiry, capacity, credential clear and process identity protect reconnect', async () => {
  let now = 10; const credentials = new GatewayCredentials({ now: () => now, maximum: 1 });
  const first = credentials.issue(2, 'webui', true)!; assert.ok(first.api_token);
  assert.equal(credentials.issue(2, 'client', false), null);
  now = 13; assert.equal(credentials.checkApi(first.api_token), false); assert.equal(credentials.take(first.token), null);
  const next = credentials.issue(2, 'webui', true)!; credentials.clear(); assert.equal(credentials.checkApi(next.api_token!), false); assert.equal(credentials.take(next.token), null);
  const old = await startGatewayHttp({ secret, version: 'same-release' });
  const bootstrap = await (await get(`${old.url}/webui/bootstrap`, secret)).json(); await old.close();
  const fresh = await startGatewayHttp({ secret, version: 'same-release' });
  try { assert.notEqual(fresh.identity.gatewayId, bootstrap.terminal.gatewayId); assert.equal((await get(`${fresh.url}/api/sessions`, bootstrap.api_token)).status, 401); assert.equal(fresh.credentials.take(bootstrap.token), null); }
  finally { await fresh.close(); }
});
test('development listener refuses missing authentication configuration', async () => {
  await assert.rejects(startGatewayHttp({ secret: ' ', version: 'same-release' }), /explicit bootstrap secret/);
});
