import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';
import type { ConfigObject } from '@nanobot/runtime';
for (const internal of [false, true]) test(`actual local WebUI/TUI clients decode ${internal ? 'internal WebUI' : 'ordinary public'} text and image turns`, { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-clients-')), source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') };
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const path of Object.values(source)) await mkdir(path);
  const bundle = join(directory, 'local-clients.mjs'), builder = spawn(process.execPath, [fileURLToPath(new URL('./gateway-client-bundle.mjs', import.meta.url))]); let errors = ''; builder.stderr.on('data', bytes => { errors += bytes; }); builder.stdin.end(JSON.stringify({ output: bundle })); const [status] = await once(builder, 'close'); assert.equal(status, 0, errors);
  const { WebUIClient, TUIClient, fetchTUIContext } = await import(pathToFileURL(bundle).href), originalSocket = globalThis.WebSocket; globalThis.WebSocket = WebSocket as unknown as typeof globalThis.WebSocket;
  const requests: ConfigObject[] = []; let calls = 0; const provider = createServer((request, response) => { void (async () => { let body = ''; for await (const bytes of request) body += bytes; requests.push(JSON.parse(body)); calls++; response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'synthetic actual-client answer' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`); })().catch(error => response.destroy(error)); });
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); const address = provider.address(); if (!address || typeof address === 'string') throw new Error('missing provider address');
  let gateway: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined, bridge: Awaited<ReturnType<typeof startInternalWebUIBridge>> | undefined, web: InstanceType<typeof WebUIClient> | undefined, terminal: InstanceType<typeof TUIClient> | undefined;
  async function until(check: () => boolean) { const deadline = Date.now() + 5000; while (!check()) { if (Date.now() > deadline) throw new Error('actual client condition timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } }
  try {
    gateway = await startIsolatedDevelopmentGateway({ enabled: true, source, target, secret: 'synthetic', version: 'same-release', model: 'synthetic-model', providerBase: `http://127.0.0.1:${address.port}/v1` });
    if (internal) bridge = await startInternalWebUIBridge(gateway);
    const url = bridge?.url ?? gateway.gateway.url, identity = gateway.gateway.identity;
    async function connection() { const token = await (await fetch(url + (internal ? '/webui/bootstrap' : '/auth/token'), { headers: { Authorization: 'Bearer synthetic' } })).json(); return `${url.replace('http:', 'ws:')}/ws?token=${token.token}&terminal_protocol=1&terminal_instance=${identity.gatewayId}`; }
    web = new WebUIClient({ url: await connection(), reconnect: false, socketFactory: (endpoint: string) => new WebSocket(endpoint) });
    const webErrors: unknown[] = [], webFrames: ConfigObject[] = [], terminalFrames: ConfigObject[] = [], terminalErrors: string[] = []; web.onError((error: unknown) => webErrors.push(error)); let ready = false; web.onReady(() => { ready = true; }); web.connect(); await until(() => ready);
    const earlyBootstrap = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(), apiHeaders = { Authorization: `Bearer ${earlyBootstrap.api_token}` }, workspaces = await (await fetch(url + '/api/workspaces', { headers: apiHeaders })).json(), scope = { ...workspaces.default_scope, project_path: join(target.workspaceRoot, 'project') }; await mkdir(scope.project_path); await writeFile(join(scope.project_path, 'AGENTS.md'), 'SYNTH_CHILD_SCOPE');
    await assert.rejects(web.newChat(5000, { ...scope, access_mode: 'full' }), /configured development workspace/); await assert.rejects(web.newChat(5000, { ...scope, project_path: source.workspaceRoot }), /configured development workspace/);
    assert.deepEqual((await (await fetch(url + '/api/sessions', { headers: apiHeaders })).json()).sessions, []); assert.equal(calls, 0); webErrors.length = 0;
    if (internal) {
      await assert.rejects(gateway.internal.webui.dispatch(false, { send() { throw new Error('unauthorized owner sent a frame'); } }, 'forbidden', 'forbidden', { type: 'new_chat' }), /access_denied/);
      const ordinary = await (await fetch(url + '/auth/token', { headers: { Authorization: 'Bearer synthetic' } })).json(), denied = new WebSocket(`${url.replace('http:', 'ws:')}/ws?token=${ordinary.token}`); denied.on('error', () => {}); const [, response] = await once(denied, 'unexpected-response'); assert.equal(response.statusCode, 403); response.resume(); denied.terminate();
      const favorite = await web.requestMutation('workspace.favorite', { path: target.workspaceRoot, pinned: true }); assert.equal(favorite.favorite_projects.length, 1); assert.deepEqual(await web.requestMutation('star_prompt.claim', {}), { show: false });
      const initialSettings = await (await fetch(url + '/api/settings', { headers: apiHeaders })).json();
      const updatedSettings = await web.requestMutation('settings.runtime_config.update', { values: { 'agents.defaults.max_tool_iterations': 7, 'agents.defaults.max_tool_result_chars': 2048 } }); assert.equal(updatedSettings.runtime_config['agents.defaults.max_tool_iterations'], 7); assert.deepEqual(updatedSettings.apply_state, { status: 'pending', sections: ['runtime'] }); assert.deepEqual(updatedSettings, await (await fetch(url + '/api/settings', { headers: apiHeaders })).json());
      await assert.rejects(web.requestMutation('settings.runtime_config.update', { values: { 'tools.exec.enable': true, 'agents.defaults.max_tool_iterations': 8 } }), /development runtime change/); assert.equal(JSON.parse(await readFile(join(target.configRoot, 'config.json'), 'utf8')).tools.exec.enable, false);
      const restoredSettings = await web.requestMutation('settings.runtime_config.update', { values: { 'agents.defaults.max_tool_iterations': initialSettings.runtime_config['agents.defaults.max_tool_iterations'], 'agents.defaults.max_tool_result_chars': initialSettings.runtime_config['agents.defaults.max_tool_result_chars'] } }); assert.equal(restoredSettings.requires_restart, false); assert.deepEqual(restoredSettings.agent, initialSettings.agent);
      const temporary = await web.newTemporaryChat(); assert.ok(temporary); web.discardTemporaryChat(temporary);
    }
    const chat = await web.newChat(5000, scope); web.onChat(chat, (event: ConfigObject) => webFrames.push(event));
    terminal = new TUIClient({ url: await connection(), expectedGatewayId: identity.gatewayId, chatId: chat, reconnect: false, onEvent: (event: ConfigObject) => terminalFrames.push(event), onStatus: (state: string, detail?: string) => { if (state === 'error') terminalErrors.push(detail ?? state); } }); terminal.connect(); await until(() => terminalFrames.some(frame => frame.event === 'attached'));
    const sessionUpdates: unknown[][] = []; web.onSessionUpdate((...args: unknown[]) => sessionUpdates.push(args)); web.setWorkspaceScope(chat, scope); await until(() => sessionUpdates.some(args => args[0] === chat && args[2])); terminal.setWorkspaceScope(scope); await until(() => terminalFrames.some(frame => frame.event === 'session_updated' && frame.workspace_scope));
    assert.equal(web.sendMessage(chat, 'synthetic actual-client input', undefined, { turnId: 'actual:1', workspaceScope: scope }), true);
    await until(() => webFrames.some(frame => frame.event === 'turn_end') && terminalFrames.some(frame => frame.event === 'turn_end'));
    assert.deepEqual(webErrors, []); assert.deepEqual(terminalErrors, []); assert.equal(calls, 1);
    assert.equal(webFrames.filter(frame => frame.event === 'message_accepted').length, 1); assert.equal(webFrames.filter(frame => frame.event === 'user_message').length, 0); assert.equal(terminalFrames.filter(frame => frame.event === 'user_message').length, 1);
    for (const frames of [webFrames, terminalFrames]) { assert.equal(frames.filter(frame => frame.event === 'delta').map(frame => frame.text).join(''), 'synthetic actual-client answer'); }
    assert.equal(webFrames.filter(frame => frame.event === 'model_request').length, 2); assert.equal(terminalFrames.filter(frame => frame.event === 'model_request').length, 0);
    assert.equal(terminal.activeChatId, chat);
    terminal.send('synthetic actual TUI input', {}, undefined, 'actual:2'); await until(() => webFrames.some(frame => frame.event === 'turn_end' && frame.turn_id === 'actual:2') && terminalFrames.some(frame => frame.event === 'turn_end' && frame.turn_id === 'actual:2')); assert.equal(calls, 2);
    assert.equal(terminalFrames.filter(frame => frame.event === 'message_accepted' && frame.turn_id === 'actual:2').length, 1); assert.equal(terminalFrames.filter(frame => frame.event === 'user_message' && frame.turn_id === 'actual:2').length, 0); assert.equal(webFrames.filter(frame => frame.event === 'user_message' && frame.turn_id === 'actual:2').length, 1);
    const image = { data_url: 'data:image/png;base64,iVBORw0KGgpTWU5USEVUSUM=', name: 'synthetic.png' };
    await web.sendAttachments(chat, '', [image], { turnId: 'actual:image' }); await until(() => terminalFrames.some(frame => frame.event === 'turn_end' && frame.turn_id === 'actual:image')); assert.equal(calls, 3);
    const media = terminalFrames.find(frame => frame.event === 'user_message' && frame.turn_id === 'actual:image')?.media_urls; assert.ok(Array.isArray(media)); assert.equal(media.length, 1);
    assert.deepEqual(webErrors, []); assert.deepEqual(terminalErrors, []);
    terminal.send('/stop', {}, undefined, 'actual:stop:tui'); await until(() => terminalFrames.some(frame => frame.event === 'message_accepted' && frame.turn_id === 'actual:stop:tui'));
    assert.equal(web.sendMessage(chat, '/stop', undefined, { turnId: 'actual:stop:web' }), true); await until(() => webFrames.some(frame => frame.event === 'message_accepted' && frame.turn_id === 'actual:stop:web'));
    assert.equal(terminalFrames.find(frame => frame.turn_id === 'actual:stop:tui')?.starts_turn, false); assert.equal(webFrames.find(frame => frame.turn_id === 'actual:stop:web')?.starts_turn, false); assert.equal(calls, 3); assert.deepEqual(webErrors, []); assert.deepEqual(terminalErrors, []);
    const bootstrap = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(); assert.deepEqual(bootstrap.terminal.webui.capabilities, []);
    const history = await (await fetch(url + '/api/sessions/' + encodeURIComponent('websocket:' + chat) + '/webui-thread', { headers: { Authorization: `Bearer ${bootstrap.api_token}` } })).json(); assert.equal(history.events.find((frame: ConfigObject) => frame.event === 'stream_end').text, 'synthetic actual-client answer'); assert.equal(calls, 3);
    const reminder = JSON.parse(await readFile(join(target.configRoot, 'webui', 'star-prompt.json'), 'utf8')); assert.equal(reminder.completed_replies, 3); assert.deepEqual(reminder.recent_turns, ['actual:1', 'actual:2', 'actual:image']);
    const context = await fetchTUIContext(url, bootstrap.api_token, chat); assert.equal(context.totalMessages, 6); assert.equal(context.replayMessages, 6); assert.ok(context.estimatedReplayTokens > 0); assert.ok(context.lastUsage); assert.equal(calls, 3); assert.equal(requests.length, 3); for (const request of requests) assert.match(JSON.stringify(request.messages), /SYNTH_CHILD_SCOPE/);
    for (const asset of ['/', '/index.html', '/assets/client.js']) assert.equal((await fetch(url + asset)).status, 404);
    if (internal) { const retired = { send() {} }; await gateway.internal.webui.disconnect(retired); await assert.rejects(gateway.internal.webui.dispatch(true, retired, 'retired', 'retired', { type: 'new_chat' }), /closing/); await gateway.internal.webui.close(); await assert.rejects(gateway.internal.webui.dispatch(true, { send() {} }, 'closed', 'closed', { type: 'new_chat' }), /closing/); }
  } finally { web?.close(); terminal?.close(); await bridge?.close(); await gateway?.close(); globalThis.WebSocket = originalSocket; provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});
