import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket, WebSocketServer } from 'ws';
import { OpenAIChatProvider, openSessionStore } from '@nanobot/runtime';
import type { ChatRequest, ConfigObject } from '@nanobot/runtime';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { GatewayUsageLedger } from '../src/gateway/usage-ledger.ts';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';

const opaque = 'SYNTHETIC_ENCRYPTED_REASONING_ITEM';
const model = 'gpt-5.4';
const initial = [{ role: 'system', content: 'synthetic instructions' }, { role: 'user', content: 'synthetic first' }];
const output = (text: string, id: string): ConfigObject[] => [
  { type: 'reasoning', id: 'reason-' + id, encrypted_content: opaque },
  { type: 'message', role: 'assistant', status: 'completed', id: 'message-' + id, content: [{ type: 'output_text', text }] },
];
function done(content: string, id: string): ConfigObject {
  return { type: 'response.completed', response: { status: 'completed', id, output: output(content, id), usage: { input_tokens: 25, output_tokens: 3, total_tokens: 28 } } };
}
async function waitFor<T>(check: () => T | undefined | false): Promise<T> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Responses fixture timed out');
}

test('Codex WebSocket continuations stay on an authenticated socket and partial output is never replayed', { timeout: 20000 }, async () => {
  let httpCalls = 0, handshakes = 0, evicted = false;
  const server = createServer((_request, response) => {
    httpCalls++;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(done('HTTP fallback', 'http-1'))}\n\n`);
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    assert.equal(request.headers.authorization, 'Bearer SYNTHETIC_CODEX');
    assert.equal(request.headers['openai-beta'], 'responses_websockets=2026-02-06');
    assert.match(String(request.headers['session-id']), /^[a-f0-9]{64}$/u);
    if (request.url === '/unsupported/responses') {
      socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    handshakes++;
    sockets.handleUpgrade(request, socket, head, peer => sockets.emit('connection', peer));
  });
  const requests: ConfigObject[] = [];
  let closedAfterPartial = false;
  sockets.on('connection', peer => {
    peer.on('message', data => {
      const request: ConfigObject = JSON.parse(data.toString());
      requests.push(request);
      assert.equal(request.type, 'response.create');
      assert.equal(request.stream, undefined);
      const serialized = JSON.stringify(request.input);
      if (serialized.includes('partial control')) {
        peer.once('close', () => { closedAfterPartial = true; });
        peer.send(JSON.stringify({ type: 'response.output_text.delta', delta: 'interrupted partial output' }), () => peer.terminate());
      } else if (serialized.includes('synthetic third') && request.previous_response_id && !evicted) {
        evicted = true;
        peer.send(JSON.stringify({ type: 'response.created', response: { id: 'negotiation-only' } }));
        peer.send(JSON.stringify({ type: 'error', status: 400, error: { code: 'previous_response_not_found' } }));
      } else if (serialized.includes('structured server failure')) {
        peer.send(JSON.stringify({ type: 'response.created', response: { id: 'before-failure' } }));
        peer.send(JSON.stringify({ type: 'response.failed', response: { error: { code: 'server_error', message: 'SYNTHETIC_PRIVATE_ERROR_DETAILS' } } }));
      } else {
        const content = serialized.includes('synthetic third') ? 'third result' : serialized.includes('synthetic second') ? 'second result' : 'first result';
        peer.send(JSON.stringify({ type: 'response.output_text.delta', delta: content }));
        peer.send(JSON.stringify(done(content, `resp-${requests.length}`)));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const options = { apiKey: 'SYNTHETIC_CODEX', oauth: 'openai_codex' as const, responses: { fallbackToChat: false, reasoningReplay: 'encrypted' as const }, responsesOwner: 'synthetic-owned-account', nativeCompaction: true };
  const provider = new OpenAIChatProvider({ ...options, apiBase: base });
  const fallback = new OpenAIChatProvider({ ...options, apiBase: base + '/unsupported' });
  const firstInput: ChatRequest = { model, sessionKey: 'websocket:one', messages: initial, max_tokens: 80, contextWindowTokens: 2000 };
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-codex-retry-usage-')), ledger = await GatewayUsageLedger.open(join(directory, 'usage.sqlite3'));
  try {
    const first = await provider.chatStream(firstInput);
    assert.equal(first.content, 'first result');
    assert.ok(first.providerState);
    assert.doesNotMatch(JSON.stringify(first.providerState), /SYNTHETIC_CODEX/u);
    assert.deepEqual(requests[0].context_management, [{ type: 'compaction', compact_threshold: 1800 }]);
    const messages = [...initial, { role: 'assistant', content: first.content }, { role: 'user', content: 'synthetic second' }];
    const second = await provider.chatStream({ ...firstInput, messages, providerState: first.providerState });
    assert.equal(second.content, 'second result');
    assert.equal(requests[1].previous_response_id, 'resp-1');
    assert.deepEqual(requests[1].input, [{ role: 'user', content: [{ type: 'input_text', text: 'synthetic second' }] }]);
    assert.equal(handshakes, 1);
    const thirdMessages = [...messages, { role: 'assistant', content: second.content }, { role: 'user', content: 'synthetic third' }];
    const third = await ledger.model('openai_codex', provider).chatStream({ ...firstInput, messages: thirdMessages, providerState: second.providerState });
    assert.equal(third.content, 'third result');
    assert.equal(third.request_count, 2);
    assert.equal(third.usage?.request_count, 2);
    const usage = await ledger.payload('UTC', true);
    const [row] = usage.providers_30d as ConfigObject[];
    assert.equal(row.requests, 2);
    assert.equal(row.failed_requests, 1);
    assert.equal(row.successful_requests, 1);
    assert.equal(row.total_tokens, 28);
    assert.ok(evicted);
    assert.equal(requests[2].previous_response_id, 'resp-2');
    assert.equal(requests[3].previous_response_id, undefined);
    assert.match(JSON.stringify(requests[3].input), new RegExp(opaque));
    assert.equal(handshakes, 2);

    const pieces: string[] = [];
    const outcome = await provider.chatStream({ ...firstInput, sessionKey: 'websocket:other', messages: [{ role: 'user', content: 'partial control' }], providerState: first.providerState }, { onContentDelta: value => { pieces.push(value); } });
    assert.equal(outcome.finish_reason, 'error');
    assert.equal(outcome.error_should_retry, false);
    assert.deepEqual(pieces, ['interrupted partial output']);
    await waitFor(() => closedAfterPartial);
    assert.equal(httpCalls, 0);
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), new RegExp(opaque));
    const failed = await provider.chatStream({ ...firstInput, sessionKey: 'websocket:server-error', messages: [{ role: 'user', content: 'structured server failure' }] });
    assert.equal(failed.finish_reason, 'error');
    assert.equal(failed.error_code, 'server_error');
    assert.equal(failed.error_should_retry, true);
    assert.doesNotMatch(JSON.stringify(failed), /SYNTHETIC_PRIVATE_ERROR_DETAILS/u);
    assert.equal(httpCalls, 0);
    assert.equal((await fallback.chatStream(firstInput)).content, 'HTTP fallback');
    assert.equal((await fallback.chatStream(firstInput)).content, 'HTTP fallback');
    assert.equal(httpCalls, 2);
  } finally {
    await Promise.all([provider.close(), fallback.close(), ledger.close()]);
    await rm(directory, { recursive: true, force: true });
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('a completed Responses turn persists private state across a gateway restart and hides it from history', { timeout: 25000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nanobot-responses-restart-'));
  const source = { configRoot: join(root, 'source-config'), stateRoot: join(root, 'source-state'), workspaceRoot: join(root, 'source-workspace') };
  const target = { configRoot: join(root, 'config'), stateRoot: join(root, 'state'), workspaceRoot: join(root, 'workspace') };
  for (const path of Object.values(source)) await mkdir(path, { mode: 0o700 });
  const calls: ConfigObject[] = [], server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    calls.push(JSON.parse(body));
    const content = calls.length === 1 ? 'synthetic first result' : 'synthetic later result';
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: content })}\n\ndata: ${JSON.stringify(done(content, String(calls.length)))}\n\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const options = { enabled: true, source, target, secret: 'synthetic-responses-gateway', version: '0.4.2', model, apiKey: 'SYNTHETIC_BOUND_RESPONSE_KEY', providerBase: `http://127.0.0.1:${address.port}/v1`, responses: true };
  let runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined, bridge: Awaited<ReturnType<typeof startInternalWebUIBridge>> | undefined;
  let socket: WebSocket | undefined;
  const stop = async () => { socket?.terminate(); await bridge?.close(); bridge = undefined; await runtime?.close(); runtime = undefined; };
  const start = async () => {
    runtime = await startIsolatedDevelopmentGateway(options);
    bridge = await startInternalWebUIBridge(runtime);
    const url = bridge.url, auth = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + options.secret } })).json();
    socket = new WebSocket(url.replace('http:', 'ws:') + '/ws?token=' + auth.token);
    const frames: ConfigObject[] = [];
    socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
    await waitFor(() => frames.find(frame => frame.event === 'ready'));
    return { frames, url, token: auth.api_token, send: (value: ConfigObject) => socket!.send(JSON.stringify(value)) };
  };
  try {
    let peer = await start();
    peer.send({ type: 'webui_request', request_id: 'responses:settings', action: 'settings.agent.update', payload: { api: { supported_apis: ['responses'], preferred_api: 'responses' } } });
    assert.equal((await waitFor(() => peer.frames.find(frame => frame.request_id === 'responses:settings'))).ok, true);
    peer.send({ type: 'new_chat' });
    const attached = await waitFor(() => peer.frames.find(frame => frame.event === 'attached')), chat = String(attached.chat_id);
    const turn = async (id: string, content: string) => {
      peer.send({ type: 'message', chat_id: chat, turn_id: id, content, webui: true });
      await waitFor(() => peer.frames.find(frame => frame.turn_id === id && frame.event === 'turn_end'));
    };
    await turn('responses:first', 'synthetic first request');
    await stop();
    const store = await openSessionStore({ workspace: target.workspaceRoot, sessionsRoot: target.stateRoot });
    try {
      const persisted = await store.state.read('websocket:' + chat);
      assert.ok(persisted?.providerState);
      assert.match(JSON.stringify(persisted.providerState), new RegExp(opaque));
      assert.doesNotMatch(JSON.stringify(persisted.messages), new RegExp(opaque));
    } finally { await store.close(); }
    peer = await start();
    peer.send({ type: 'attach', chat_id: chat });
    await waitFor(() => peer.frames.find(frame => frame.event === 'attached'));
    const history = await (await fetch(peer.url + '/api/sessions/' + encodeURIComponent('websocket:' + chat) + '/webui-thread', { headers: { Authorization: 'Bearer ' + peer.token } })).json();
    assert.doesNotMatch(JSON.stringify(history), new RegExp(opaque));
    await turn('responses:second', 'synthetic after process restart');
    assert.equal(calls.length, 2);
    assert.match(JSON.stringify(calls[1].input), new RegExp(opaque));
    assert.doesNotMatch(JSON.stringify(peer.frames), new RegExp(opaque));
  } finally {
    await stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('native compaction keeps the returned compact prefix and detects an incompatible endpoint', { timeout: 10000 }, async () => {
  const calls: ConfigObject[] = [];
  const server = createServer(async (request, response) => {
    let source = '';
    for await (const chunk of request) source += chunk;
    const body = JSON.parse(source);
    calls.push(body);
    if (body.model === 'incompatible-model' && body.context_management) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 'unknown_parameter', param: 'context_management' } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    const result = calls.length === 1 ? [{ type: 'compaction', encrypted_content: 'PRIVATE_COMPACT_PREFIX' }, ...output('first result', 'first')] : output('later result', 'later');
    response.end(JSON.stringify({ status: 'completed', output: result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const provider = new OpenAIChatProvider({
    apiBase: `http://127.0.0.1:${address.port}/v1`, responsesOwner: 'synthetic-compaction-owner',
    responses: { fallbackToChat: false }, nativeCompaction: true,
  });
  try {
    const request: ChatRequest = { messages: initial, model, sessionKey: 'private:compaction', contextWindowTokens: 2000, max_tokens: 80 };
    const first = await provider.chat(request);
    assert.equal(first.content, 'first result');
    assert.ok(first.providerState);
    const amended = [...initial, { role: 'assistant', content: first.content }, { role: 'user', content: 'after compaction' }];
    await provider.chat({ ...request, messages: amended, providerState: first.providerState });
    const wire = JSON.stringify(calls[1].input);
    assert.match(wire, /PRIVATE_COMPACT_PREFIX/u);
    assert.doesNotMatch(wire, /synthetic first/u);
    const incompatible = { ...request, model: 'incompatible-model', sessionKey: 'private:other' };
    assert.equal((await provider.chat(incompatible)).request_count, 2);
    await provider.chat(incompatible);
    assert.equal(calls.length, 5);
    assert.ok(calls[2].context_management);
    assert.equal(calls[3].context_management, undefined);
    assert.equal(calls[4].context_management, undefined);
  } finally {
    await provider.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Codex compacts measured replay state before generation, keeping pending tool pairs and hiding compaction progress', { timeout: 15000 }, async () => {
  const server = createServer((_request, response) => { response.writeHead(500); response.end(); });
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => sockets.handleUpgrade(request, socket, head, peer => sockets.emit('connection', peer)));
  const requests: ConfigObject[] = [];
  const compactItem = { type: 'compaction', encrypted_content: 'SYNTHETIC_PRIVATE_TRIGGER_SUMMARY' };
  const tool = { type: 'function_call', call_id: 'pending-call', name: 'synthetic_tool', arguments: '{}' };
  let mode: 'success' | 'unsupported' | 'cancel' = 'success', onTrigger: (() => void) | undefined;
  sockets.on('connection', peer => peer.on('message', data => {
    const body: ConfigObject = JSON.parse(data.toString());
    requests.push(body);
    const input = body.input as ConfigObject[];
    if (input.some(item => item.type === 'compaction_trigger')) {
      onTrigger?.();
      if (mode === 'cancel') return;
      if (mode === 'unsupported') {
        peer.send(JSON.stringify({ type: 'error', status: 400, error: { message: 'Unknown input type compaction_trigger' } }));
        return;
      }
      peer.send(JSON.stringify({ type: 'response.output_text.delta', delta: 'private compaction progress' }));
      peer.send(JSON.stringify({ type: 'response.completed', response: {
        status: 'completed', id: 'compact-result', output: [compactItem], usage: { input_tokens: 1870, output_tokens: 10, total_tokens: 1880 },
      } }));
      return;
    }
    if (input.some(item => item.type === 'function_call_output')) {
      peer.send(JSON.stringify({ type: 'response.output_text.delta', delta: 'ordinary reply' }));
      peer.send(JSON.stringify(done('ordinary reply', 'generated')));
    } else {
      peer.send(JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: tool }));
      peer.send(JSON.stringify({ type: 'response.completed', response: {
        status: 'completed', id: 'initial-tool', output: [tool], usage: { input_tokens: 1850, output_tokens: 66, total_tokens: 1916 },
      } }));
    }
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const options = {
    apiBase: `http://127.0.0.1:${address.port}`, apiKey: 'SYNTHETIC_CODEX', oauth: 'openai_codex' as const,
    responsesOwner: 'synthetic-compact-account', responses: { fallbackToChat: false }, nativeCompaction: true,
  };
  const provider = new OpenAIChatProvider(options), incompatible = new OpenAIChatProvider(options);
  const prepare = async (owner: OpenAIChatProvider, sessionKey: string): Promise<ChatRequest> => {
    const request = { model, sessionKey, max_tokens: 80, contextWindowTokens: 2000, messages: initial };
    const first = await owner.chatStream(request);
    const callId = first.tool_calls[0].id;
    assert.match(callId, /^pending-call\|fc_/u);
    assert.ok(first.providerState);
    return { ...request, providerState: first.providerState, messages: [
      ...initial, { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name: tool.name, arguments: '{}' } }] },
      { role: 'tool', tool_call_id: callId, content: 'pending tool result' },
    ] };
  };
  try {
    const followup = await prepare(provider, 'websocket:trigger-success'), streamed: string[] = [];
    const result = await provider.chatStream(followup, { onContentDelta: text => { streamed.push(text); } });
    assert.equal(result.content, 'ordinary reply');
    assert.deepEqual(streamed, ['ordinary reply']);
    assert.equal(result.request_count, 2);
    assert.equal(result.usage?.total_tokens, 1908);
    assert.equal(result.providerState?.payload.context_tokens, 28);
    assert.equal(requests.length, 3);
    assert.deepEqual((requests[1].input as ConfigObject[]).map(item => item.type ?? item.role), ['user', 'compaction_trigger']);
    assert.deepEqual((requests[2].input as ConfigObject[]).map(item => item.type ?? item.role), ['user', 'compaction', 'function_call', 'function_call_output']);
    assert.equal(requests[2].previous_response_id, undefined);
    assert.match(JSON.stringify(result.providerState), /SYNTHETIC_PRIVATE_TRIGGER_SUMMARY/u);
    assert.doesNotMatch(JSON.stringify(result.providerState), /compaction_trigger/u);

    mode = 'unsupported';
    const unsupported = await prepare(incompatible, 'websocket:trigger-unsupported');
    assert.equal((await incompatible.chatStream(unsupported)).content, 'ordinary reply');
    assert.equal(requests.length, 6);
    assert.match(JSON.stringify(requests[4].input), /compaction_trigger/u);
    assert.equal(requests[5].context_management, undefined);
    assert.match(JSON.stringify(requests[5].input), /pending tool result/u);
    await incompatible.chatStream(unsupported);
    assert.equal(requests.length, 7);
    assert.doesNotMatch(JSON.stringify(requests[6].input), /compaction_trigger/u);

    mode = 'cancel';
    const cancelled = await prepare(provider, 'websocket:trigger-cancel'), controller = new AbortController();
    onTrigger = () => controller.abort();
    await assert.rejects(provider.chatStream(cancelled, {}, controller.signal), { name: 'AbortError' });
    assert.equal(requests.length, 9);
    assert.match(JSON.stringify(requests.at(-1)?.input), /compaction_trigger/u);
  } finally {
    await Promise.all([provider.close(), incompatible.close()]);
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('xAI closes incomplete hosted searches and recovers once with cumulative attempt usage', { timeout: 15000 }, async () => {
  const observed = new Map<string, string[]>();
  const server = createServer(async (request, response) => {
    const route = new URL(request.url!, 'http://127.0.0.1').searchParams.get('fixture')!;
    const requests = observed.get(route) ?? [];
    requests.push(String(request.headers['x-grok-req-id']));
    observed.set(route, requests);
    let body = '';
    for await (const part of request) body += part;
    assert.equal(JSON.parse(body).max_turns, 5);
    const incomplete = route !== 'recovers' || requests.length === 1;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (event: ConfigObject) => response.write(`data: ${JSON.stringify(event)}\n\n`);
    send({ type: 'response.custom_tool_call_input.done', item_id: 'search-' + requests.length, input: '{"query":"synthetic search"}' });
    if (!incomplete) send({ type: 'response.output_item.done', item: { id: 'search-' + requests.length, type: 'custom_tool_call', name: 'x_search_posts' } });
    send({ type: 'response.output_text.delta', delta: incomplete ? 'partial search output' : 'complete search output' });
    send({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 } } });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/v1`;
  const providers: OpenAIChatProvider[] = [];
  async function run(fixture: string, allowRecovery: boolean) {
    const provider = new OpenAIChatProvider({
      apiBase: base, apiKey: 'SYNTHETIC_XAI', oauth: 'xai_grok',
      responses: { fallbackToChat: false }, extraBody: { tools: [{ type: 'x_search' }] }, extraQuery: { fixture },
    });
    providers.push(provider);
    const timeline: string[] = [];
    const result = await provider.chatStream({ messages: [{ role: 'user', content: 'synthetic search input' }] }, {
      onContentDelta: text => { timeline.push(text); },
      onToolCallDelta: event => { timeline.push(`${event.name}:${event.phase}`); },
      ...(allowRecovery ? { onStreamRecover: () => { timeline.push('recover'); } } : {}),
    });
    return { result, timeline };
  }
  try {
    const denied = await run('no-recover', false);
    assert.equal(denied.result.finish_reason, 'error');
    assert.equal(denied.result.error_should_retry, false);
    assert.equal(denied.result.usage?.total_tokens, 12);
    assert.deepEqual(denied.timeline, ['x_search:start', 'partial search output', 'x_search:error']);
    assert.equal(observed.get('no-recover')?.length, 1);

    const recovered = await run('recovers', true);
    assert.equal(recovered.result.content, 'complete search output');
    assert.equal(recovered.result.usage?.total_tokens, 24);
    assert.equal(recovered.result.request_count, 2);
    assert.deepEqual(recovered.timeline, ['x_search:start', 'partial search output', 'x_search:error', 'recover', 'x_search:start', 'x_search:end', 'complete search output']);
    assert.equal(new Set(observed.get('recovers')).size, 2);

    const exhausted = await run('still-incomplete', true);
    assert.equal(exhausted.result.finish_reason, 'error');
    assert.equal(exhausted.result.usage?.total_tokens, 24);
    assert.equal(exhausted.result.request_count, 2);
    assert.equal(exhausted.timeline.filter(event => event === 'recover').length, 1);
    assert.equal(exhausted.timeline.filter(event => event === 'x_search:error').length, 2);
  } finally {
    await Promise.all(providers.map(provider => provider.close()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
