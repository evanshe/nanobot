import assert from 'node:assert/strict';
import { request } from 'node:http';
import { once } from 'node:events';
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

test('authenticated SQLite reads project complete text turns with Python identities and paging', async () => {
  const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { openSessionStore, GatewayReads, HistoryFact } = await import('@nanobot/runtime');
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-http-')), workspace = join(directory, 'workspace');
  await mkdir(workspace); const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') });
  const key = 'websocket:synthetic', session = await store.state.get(key);
  session.messages.push({ role: 'user', content: 'synthetic one', timestamp: '2026-01-01T00:00:00' });
  await store.state.prepareInput(session);
  for (let turn = 0; turn < 2; turn++) await store.state.appendHistory(key, [
    new HistoryFact('input', { text: `synthetic ${turn}`, input_id: `input-${turn}` }, { turnId: `turn-${turn}`, phase: 'user', sequence: 1, createdAtMs: 1000 + turn * 100 }),
    new HistoryFact('model_request', { request_id: `request-${turn}`, run_id: `run-${turn}`, sequence: 1, phase: 'started', request_usage: null, response_input_ids: [`input-${turn}`], context_graph: { nodes: [{ path: 'AGENTS.md', name: 'AGENTS.md', tokens: 4, state: 'loaded' }, { path: 'skills/SKILL.md', name: 'SKILL.md', tokens: 0, state: 'discovered' }], edges: [{ source: 'AGENTS.md', target: 'skills/SKILL.md' }] } }, { turnId: `turn-${turn}`, phase: 'activity', sequence: 2, createdAtMs: 1005 + turn * 100 }),
    new HistoryFact('reasoning', { text: 'synthetic reason' }, { turnId: `turn-${turn}`, phase: 'reasoning', sequence: 2, createdAtMs: 1010 + turn * 100 }),
    new HistoryFact('answer', { text: 'synthetic answer' }, { turnId: `turn-${turn}`, phase: 'answer', sequence: 3, createdAtMs: 1020 + turn * 100 }),
    new HistoryFact('completion', { outcome: 'completed' }, { turnId: `turn-${turn}`, phase: 'complete', sequence: 4, createdAtMs: 1030 + turn * 100 }),
  ], session.generation);
  const privateSession = await store.state.get('websocket:private'); privateSession.metadata.session_type = 'subagent'; await store.state.prepareInput(privateSession);
  const gateway = await startGatewayHttp({ secret, version: 'same-release', reads: new GatewayReads(store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }) });
  try {
    const bootstrap = await (await get(`${gateway.url}/webui/bootstrap`, secret)).json();
    const headers = { Authorization: `Bearer ${bootstrap.api_token}` };
    const rows = await (await fetch(`${gateway.url}/api/sessions`, { headers })).json();
    assert.deepEqual(rows.sessions.map((row: { key: string }) => row.key), [key]);
    assert.equal(rows.sessions[0].path, undefined); assert.equal(rows.sessions[0].metadata, undefined);
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    async function expected(query: object) {
      const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-read-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root } });
      let output = '', errors = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; });
      child.stdin.end(JSON.stringify({ database: join(store.location.sessionsDirectory, 'sessions.sqlite3'), key, ...query }));
      const [status] = await once(child, 'close'); assert.equal(status, 0, errors); return JSON.parse(output);
    }
    let before: string | undefined;
    for (let page = 0; page < 2; page++) {
      const query = new URLSearchParams({ limit: '1', include_model_requests: '1', ...(before ? { before } : {}) });
      const response = await fetch(`${gateway.url}/api/sessions/${encodeURIComponent(key)}/webui-thread?${query}`, { headers });
      assert.equal(response.status, 200); const actual = await response.json(); delete actual.workspace_scope;
      assert.deepEqual(actual, await expected({ limit: 1, ...(before ? { before } : {}) }));
      before = actual.page.before_cursor;
    }
    assert.equal(before, null);
    for (const suffix of ['?limit=no', '?direction=oldest', '?after=bad&before=bad']) assert.equal((await fetch(`${gateway.url}/api/sessions/${encodeURIComponent(key)}/webui-thread${suffix}`, { headers })).status, 400);
    assert.equal((await fetch(`${gateway.url}/api/sessions/cli%3Asecret/webui-thread`, { headers })).status, 404);
    assert.equal((await fetch(`${gateway.url}/api/sessions/websocket%3Aprivate/webui-thread`, { headers })).status, 404);
    assert.equal((await fetch(`${gateway.url}/api/sessions/websocket%3Amissing/webui-thread`, { headers })).status, 404);
    assert.equal((await store.state.listSessions()).length, 2);
    await store.state.appendHistory(key, [new HistoryFact('answer', { text: 'media', media: ['/synthetic/private.png'] }, { turnId: 'media' })], session.generation);
    const unsupported = await fetch(`${gateway.url}/api/sessions/${encodeURIComponent(key)}/webui-thread`, { headers });
    assert.equal(unsupported.status, 501); assert.doesNotMatch(await unsupported.text(), /private.png/);
  } finally { await gateway.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
