import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import type { OAuthName } from '../src/gateway/oauth-contract.ts';
import type { ConfigObject } from '../src/config/decoder.ts';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';
import { OAuthFixture, oauthNames } from './provider-oauth-fixture.ts';

async function until<T>(condition: () => T | undefined | false): Promise<T> {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const found = condition();
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for synthetic OAuth gateway state');
}

test('authenticated OAuth login, account execution, coalesced refresh, restart and logout own their private state', { timeout: 35_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-provider-oauth-execution-'));
  const source = { configRoot: join(root, 'source-config'), stateRoot: join(root, 'source-state'), workspaceRoot: join(root, 'source-workspace') };
  const target = { configRoot: join(root, 'config'), stateRoot: join(root, 'state'), workspaceRoot: join(root, 'workspace') };
  for (const path of Object.values(source)) await mkdir(path, { mode: 0o700 });
  const fixture = new OAuthFixture();
  const server = createServer((request, response) => void fixture.serve(request, response).then(owned => {
    if (!owned) { response.writeHead(500); response.end('unexpected provider route'); }
  }).catch(error => response.destroy(error)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  fixture.origin = `http://127.0.0.1:${address.port}`;
  const options = {
    enabled: true, registeredProviders: true, source, target, secret: 'synthetic-oauth-gateway', version: '0.4.2',
    providerBase: fixture.origin + '/v1', apiKey: 'SYNTHETIC_DEFAULT_PROVIDER', model: 'synthetic-default',
    oauthFixtures: oauthNames.map(provider => ({ provider, mockOrigin: fixture.origin })),
  };
  let runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined, bridge: Awaited<ReturnType<typeof startInternalWebUIBridge>> | undefined;
  const sockets: WebSocket[] = [];
  let serial = 0;
  const start = async () => {
    runtime = await startIsolatedDevelopmentGateway(options);
    bridge = await startInternalWebUIBridge(runtime);
    const base = bridge.url;
    const auth = await (await fetch(base + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + options.secret } })).json();
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws?token=' + auth.token), frames: ConfigObject[] = [];
    sockets.push(socket);
    socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
    await until(() => frames.find(frame => frame.event === 'ready'));
    return {
      frames,
      read: async (path: string) => (await fetch(base + path, { headers: { Authorization: 'Bearer ' + auth.api_token } })).json(),
      send: (frame: ConfigObject) => socket.send(JSON.stringify(frame)),
      async settings(action: string, payload: ConfigObject, assumeSuccess = true): Promise<ConfigObject> {
        const requestId = 'oauth:settings:' + serial++;
        socket.send(JSON.stringify({ type: 'webui_request', request_id: requestId, action, payload }));
        const receipt = await until(() => frames.find(frame => frame.request_id === requestId));
        assert.equal(receipt.ok, assumeSuccess, JSON.stringify(receipt.error));
        return (assumeSuccess ? receipt.result : receipt.error) as ConfigObject;
      },
    };
  };
  const close = async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    await bridge?.close(); bridge = undefined;
    await runtime?.close(); runtime = undefined;
  };
  try {
    let peer = await start();
    for (const provider of oauthNames) {
      const begin = await peer.settings('settings.provider.oauth_login', { provider, remote_browser: true });
      assert.equal(begin.status, 'authorization_required');
      const url = new URL(String(begin.authorization_url));
      assert.equal(url.origin, fixture.origin);
      assert.doesNotMatch(JSON.stringify(begin), /SYN_(?:DEVICE_SECRET|ACCESS|REFRESH)/u);
      const args: ConfigObject = { provider, flow_id: begin.flow_id };
      if (provider === 'openai_codex') {
        fixture.challenges.set(provider, url.searchParams.get('code_challenge')!);
        const callback = new URL(url.searchParams.get('redirect_uri')!);
        callback.searchParams.set('state', 'wrong-state');
        callback.searchParams.set('code', 'synthetic-code');
        assert.equal((await peer.settings('settings.provider.oauth_complete', { ...args, authorization_response: callback.href }, false)).status, 400);
        callback.searchParams.set('state', url.searchParams.get('state')!);
        args.authorization_response = callback.href;
      } else if (provider === 'xai_grok') {
        fixture.challenges.set(provider, url.searchParams.get('code_challenge')!);
        const callback = new URL(url.searchParams.get('redirect_uri')!);
        callback.searchParams.set('state', url.searchParams.get('state')!);
        callback.searchParams.set('code', 'synthetic-code');
        const origin = 'https://accounts.x.ai';
        const headers = { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Private-Network': 'true', 'Access-Control-Request-Headers': 'content-type' };
        const preflight = await fetch(callback, { method: 'OPTIONS', headers });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
        assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
        const blocked = await fetch(callback, { method: 'OPTIONS', headers: { ...headers, Origin: 'https://synthetic.invalid' } });
        assert.equal(blocked.status, 403);
        assert.equal(blocked.headers.get('access-control-allow-origin'), null);
        assert.equal((await fetch(callback, { headers: { Origin: 'https://synthetic.invalid' } })).status, 400);
        const accepted = await fetch(callback, { headers: { Origin: origin } });
        assert.equal(accepted.status, 200);
        assert.equal(accepted.headers.get('access-control-allow-origin'), origin);
      } else {
        assert.equal(begin.user_code, 'SYN-CODE');
        assert.equal((await peer.settings('settings.provider.oauth_complete', args)).status, 'pending');
        await new Promise(resolve => setTimeout(resolve, 1100));
      }
      const result = await peer.settings('settings.provider.oauth_complete', args);
      const rows = result.providers as ConfigObject[];
      const account = rows.find(row => row.name === provider)!;
      assert.equal(account.configured, true);
      assert.equal(account.oauth_login_supported, true);
      assert.doesNotMatch(JSON.stringify(result), /SYN_(?:ACCESS|REFRESH|GITHUB)/u);
    }

    const execute = async (provider: OAuthName, turns = 1, select = true) => {
      if (select) await peer.settings('settings.agent.update', { provider, model: provider + '/synthetic-oauth-model' });
      const chats: string[] = [];
      for (let index = 0; index < turns; index++) {
        const count = peer.frames.filter(frame => frame.event === 'attached').length;
        peer.send({ type: 'new_chat' });
        const attached = await until(() => peer.frames.filter(frame => frame.event === 'attached')[count]);
        chats.push(String(attached.chat_id));
      }
      return Promise.all(chats.map(async chatId => {
        const id = 'oauth:turn:' + serial++;
        peer.send({ type: 'message', chat_id: chatId, turn_id: id, content: 'synthetic model input', webui: true });
        const frame = await until(() => peer.frames.find(frame => frame.turn_id === id && frame.event === 'turn_end'));
        return { id, frame };
      }));
    };

    await execute('openai_codex', 2);
    await execute('github_copilot');
    await execute('xai_grok');
    assert.deepEqual([...fixture.refreshes], [['openai_codex', 1], ['xai_grok', 1]]);
    assert.equal(fixture.exchangeCount, 1);
    assert.deepEqual(fixture.models.map(call => call.provider), ['openai_codex', 'openai_codex', 'github_copilot', 'xai_grok']);
    assert.ok(fixture.models.filter(call => call.provider === 'openai_codex').every(call => call.body.max_output_tokens === undefined && typeof call.body.prompt_cache_key === 'string'));
    for (const provider of oauthNames) {
      const path = '/api/settings/provider-models?provider=' + provider;
      const first = await peer.read(path);
      const second = await peer.read(path);
      assert.equal(first.models[0].id, provider.replaceAll('_', '-') + '/synthetic-oauth-model');
      assert.equal(first.source, 'remote');
      assert.equal(second.source, 'cache');
      assert.deepEqual(first.models, second.models);
      assert.equal(fixture.catalogs.get(provider), 1);
    }
    const codex = join(target.configRoot, 'auth', 'codex.json');
    assert.equal((await stat(codex)).mode & 0o777, 0o600);
    assert.match(await readFile(codex, 'utf8'), /SYN_REFRESH_openai_codex_1/u);

    await close();
    peer = await start();
    await execute('xai_grok', 1, false);
    assert.equal(fixture.models.at(-1)?.auth, 'Bearer SYN_ACCESS_xai_grok_1');
    assert.equal(fixture.refreshes.get('xai_grok'), 1);

    await peer.settings('settings.provider.oauth_logout', { provider: 'xai_grok' });
    await assert.rejects(readFile(join(target.configRoot, 'auth', 'xai.json')), { code: 'ENOENT' });
    const count = fixture.models.length;
    await execute('xai_grok', 1, false);
    assert.equal(fixture.models.length, count);
    const catalog = await peer.read('/api/settings/provider-models?provider=xai_grok');
    assert.equal(catalog.error_kind, 'auth_required');
    const relogin = await peer.settings('settings.provider.oauth_login', { provider: 'xai_grok', remote_browser: true });
    fixture.challenges.set('xai_grok', new URL(String(relogin.authorization_url)).searchParams.get('code_challenge')!);
    await peer.settings('settings.provider.oauth_complete', { provider: 'xai_grok', flow_id: relogin.flow_id, authorization_response: 'synthetic-code' });
    let release = () => {};
    fixture.interruptRefresh = () => new Promise<void>(resolve => { release = resolve; });
    const pendingTurn = execute('xai_grok', 1, false);
    await until(() => fixture.refreshes.get('xai_grok') === 2);
    try {
      await peer.settings('settings.provider.oauth_logout', { provider: 'xai_grok' });
    } finally { release(); }
    await pendingTurn;
    await assert.rejects(readFile(join(target.configRoot, 'auth', 'xai.json')), { code: 'ENOENT' });
    assert.equal(fixture.models.length, count);
    const codexUsage = async () => ((await peer.read('/api/settings/usage?details=true')).providers_30d as ConfigObject[]).find(row => row.provider === 'openai_codex')!;
    const previousUsage = await codexUsage();
    fixture.interruptRefresh = undefined;
    fixture.rejectNextModel = 'openai_codex';
    await execute('openai_codex');
    assert.equal(fixture.refreshes.get('openai_codex'), 2);
    assert.deepEqual(fixture.models.slice(-2).map(call => call.auth), ['Bearer SYN_ACCESS_openai_codex_1', 'Bearer SYN_ACCESS_openai_codex_2']);
    const currentUsage = await codexUsage();
    assert.equal(Number(currentUsage.requests) - Number(previousUsage.requests), 2);
    assert.equal(Number(currentUsage.failed_requests) - Number(previousUsage.failed_requests), 1);
    assert.equal(Number(currentUsage.successful_requests) - Number(previousUsage.successful_requests), 1);
    assert.doesNotMatch(JSON.stringify(peer.frames), /SYN_(?:ACCESS|REFRESH|GITHUB|COPILOT_LEASE)/u);
  } finally {
    await close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
