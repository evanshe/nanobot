import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';
import { GatewayReads, HistoryFact, AgentLoop, ContextBuilder, MessageBus, GatewayChat, openSessionStore, startGatewayHttp } from '@nanobot/runtime';
import type { AgentRuntime, ConfigObject } from '@nanobot/runtime';
import { GatewayAttachments } from '../src/gateway/attachments.ts';
import { GatewayMedia } from '../src/gateway/media.ts';
async function connect(url: string, client = false) {
  const bootstrap = await (await fetch(url + (client ? '/auth/token' : '/webui/bootstrap'), { headers: { Authorization: 'Bearer synthetic' } })).json(); const socket = new WebSocket(`${url.replace('http:', 'ws:')}/ws?token=${bootstrap.token}`), [data] = await once(socket, 'message'); const frames: ConfigObject[] = []; let wake: (() => void) | undefined;
  socket.on('message', data => { frames.push(JSON.parse(data.toString())); wake?.(); });
  async function next(event: string): Promise<ConfigObject> { const deadline = Date.now() + 3000; while (true) { const index = frames.findIndex(frame => frame.event === event); if (index >= 0) return frames.splice(index, 1)[0]; const left = deadline - Date.now(); if (left <= 0) throw new Error('missing ' + event); await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => { wake = undefined; reject(new Error('missing ' + event)); }, left); wake = () => { clearTimeout(timer); wake = undefined; resolve(); }; }); } }
  return { socket, bootstrap, ready: JSON.parse(data.toString()), next, send(value: ConfigObject) { socket.send(JSON.stringify(value)); } };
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

test('two real client sockets submit one uploaded image turn and reopened model replay retains the image', { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-image-chat-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin'); await mkdir(workspace); await mkdir(builtin);
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+N1kAAAAASUVORK5CYII=', 'base64'), defaults = { defaultWorkspace: workspace, defaultRestrictToWorkspace: true };
  let calls = 0, release!: () => void; const held = new Promise<void>(resolve => { release = resolve; }), modelInputs: string[] = [];
  async function create() {
    const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), bus = new MessageBus<AgentRuntime>(), uploads = await GatewayAttachments.create(join(directory, 'staging')), media = await GatewayMedia.create(join(directory, 'media'), store.state, defaults);
    const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', maxTokens: 32, temperature: 0, contextWindowTokens: 10000, model: { chatStream: async (request, callbacks, signal) => { calls++; modelInputs.push(JSON.stringify(request.messages)); await callbacks?.onContentDelta?.('synthetic ', signal!); if (calls === 1) await held; await callbacks?.onContentDelta?.('image answer', signal!); return { content: 'synthetic image answer', reasoning_content: null, finish_reason: 'stop', tool_calls: [], usage: null }; } } }) });
    const chat = new GatewayChat(loop, store.state, bus, { streaming: true, uploads, media }), gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', attachments: uploads, media, chat, reads: new GatewayReads(store.state, defaults, media) });
    return { gateway, store, async close() { await gateway.close(); await loop.close(); await store.close(); } };
  }
  let runtime = await create();
  try {
    const a = await connect(runtime.gateway.url, true), b = await connect(runtime.gateway.url, true), owner = await connect(runtime.gateway.url);
    a.send({ type: 'new_chat', request_id: 'image:create' }); const id = String((await a.next('attached')).chat_id); b.send({ type: 'attach', chat_id: id }); await b.next('attached');
    const uploaded = await (await fetch(runtime.gateway.url + '/api/attachments', { method: 'POST', headers: { Authorization: `Bearer ${a.ready.upload.token}`, 'Content-Type': 'image/png', 'X-Attachment-Name': 'synthetic.png' }, body: bytes })).json();
    b.send({ type: 'message', chat_id: id, content: 'forbidden', media: [{ reference: uploaded.reference }] }); assert.equal((await b.next('error')).detail, 'Invalid attachment reference'); assert.equal(calls, 0);
    a.send({ type: 'message', chat_id: id, content: '', turn_id: 'image:1', webui: true, media: [{ reference: uploaded.reference, name: 'synthetic.png' }] }); const accepted = await a.next('message_accepted'); assert.equal((accepted.media_urls as ConfigObject[]).length, 1); const url = String((accepted.media_urls as ConfigObject[])[0].url);
    assert.equal((await b.next('user_message')).turn_id, 'image:1'); assert.equal((await b.next('delta')).text, 'synthetic '); assert.ok(modelInputs[0].includes(bytes.toString('base64'))); assert.equal(calls, 1);
    const disconnected = once(a.socket, 'close'); a.socket.close(); await disconnected; release(); await b.next('stream_end'); assert.equal((await b.next('turn_end')).outcome, 'completed'); assert.equal(calls, 1);
    const image = await fetch(runtime.gateway.url + url); assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes);
    const path = `/api/sessions/${encodeURIComponent('websocket:' + id)}/webui-thread`, history = await (await fetch(runtime.gateway.url + path, { headers: { Authorization: `Bearer ${owner.bootstrap.api_token}` } })).json(); assert.equal(history.events[0].text, ''); assert.equal(history.events[0].media_urls.length, 1);
    b.send({ type: 'message', chat_id: id, content: 'duplicate', turn_id: 'image:1' }); assert.match(String((await b.next('error')).detail), /already accepted/); assert.equal(calls, 1);
    await runtime.close(); runtime = await create();
    const fresh = await connect(runtime.gateway.url, true), freshOwner = await connect(runtime.gateway.url); fresh.send({ type: 'attach', chat_id: id }); await fresh.next('attached');
    const recovered = await (await fetch(runtime.gateway.url + path, { headers: { Authorization: `Bearer ${freshOwner.bootstrap.api_token}` } })).json(); assert.equal(recovered.events[0].media_urls[0].mime, 'image/png'); assert.equal(calls, 1);
    fresh.send({ type: 'message', chat_id: id, content: 'follow-up synthetic', turn_id: 'image:2' }); await fresh.next('message_accepted'); await fresh.next('turn_end'); assert.equal(calls, 2); assert.ok(modelInputs[1].includes(bytes.toString('base64')));
  } finally { release(); await runtime.close(); await rm(directory, { recursive: true, force: true }); }
});

test('ordinary uploaded documents and one video retain lazy references, safe downloads and restart replay', { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-general-media-')), workspace = join(directory, 'workspace'), builtin = join(directory, 'builtin'); await mkdir(workspace); await mkdir(builtin);
  const defaults = { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }, requests: ConfigObject[][] = [];
  async function create() {
    const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), uploads = await GatewayAttachments.create(join(directory, 'staging')), media = await GatewayMedia.create(join(directory, 'media'), store.state, defaults), bus = new MessageBus<AgentRuntime>();
    const loop = new AgentLoop({ state: store.state, bus, context: new ContextBuilder(workspace, { builtinSkillsDirectory: builtin }), dataDirectory: join(directory, 'data'), tools: { definitions: [], validate: () => [], execute: async () => { throw new Error('no tools'); } }, runtimeForSession: async () => ({ runtimeId: 'synthetic', modelName: 'synthetic', maxTokens: 32, temperature: 0, contextWindowTokens: 10000, model: { chatStream: async request => { requests.push(structuredClone([...request.messages])); return { content: 'synthetic media answer', reasoning_content: null, finish_reason: 'stop', tool_calls: [], usage: null }; } } }) });
    const chat = new GatewayChat(loop, store.state, bus, { uploads, media, workspaceDefaults: defaults }), gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', chat, attachments: uploads, media, reads: new GatewayReads(store.state, defaults, media) });
    return { store, gateway, async close() { await gateway.close(); await loop.close(); await store.close(); } };
  }
  let runtime = await create();
  try {
    const owner = await connect(runtime.gateway.url, true), api = await connect(runtime.gateway.url); owner.send({ type: 'new_chat' }); const chat = String((await owner.next('attached')).chat_id), key = 'websocket:' + chat;
    const formats = [['application/pdf', 'paper.pdf'], ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'letter.docx'], ['text/markdown', 'notes.md'], ['application/json', 'data.json'], ['video/mp4', 'clip.mp4']];
    const references = [];
    for (const [mime, name] of formats) { const upload = await fetch(runtime.gateway.url + '/api/attachments', { method: 'POST', headers: { Authorization: `Bearer ${owner.ready.upload.token}`, 'Content-Type': mime, 'X-Attachment-Name': name }, body: 'synthetic opaque file bytes' }); assert.equal(upload.status, 201); references.push({ reference: (await upload.json()).reference, name }); }
    owner.send({ type: 'message', chat_id: chat, turn_id: 'general:1', content: 'inspect later', media: references }); const accepted = await owner.next('message_accepted'); await owner.next('turn_end'); assert.equal(requests.length, 1);
    const descriptors = accepted.media_urls as ConfigObject[]; assert.deepEqual(descriptors.map(item => item.kind), ['file', 'file', 'file', 'file', 'video']);
    const user = requests[0].at(-1)!; assert.equal(typeof user.content, 'string'); assert.match(String(user.content), /^inspect later\n\n\[Attachment: /); assert.equal(String(user.content).match(/\[Attachment:/g)?.length, 5); assert.doesNotMatch(JSON.stringify(user), /synthetic opaque file bytes|image_url/);
    for (const descriptor of descriptors) { const response = await fetch(runtime.gateway.url + descriptor.url); assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), descriptor.mime); assert.match(response.headers.get('content-disposition')!, descriptor.kind === 'video' ? /^inline;/ : /^attachment;/); assert.equal(await response.text(), 'synthetic opaque file bytes'); }
    const historyPath = '/api/sessions/' + encodeURIComponent(key) + '/webui-thread', headers = { Authorization: 'Bearer ' + api.bootstrap.api_token }, history = await (await fetch(runtime.gateway.url + historyPath, { headers })).json(); assert.equal(history.events[0].text, 'inspect later'); assert.equal(history.events[0].media_urls.length, 5); assert.doesNotMatch(JSON.stringify(history), /\.bin|Attachment:/);
    const canonical = await runtime.store.state.read(key); assert.equal(canonical!.messages[0].media, undefined);
    const oldURL = String(descriptors[0].url); await runtime.close(); runtime = await create(); assert.equal((await fetch(runtime.gateway.url + oldURL)).status, 403);
    const fresh = await connect(runtime.gateway.url, true), freshApi = await connect(runtime.gateway.url); fresh.send({ type: 'attach', chat_id: chat }); await fresh.next('attached'); const reopened = await (await fetch(runtime.gateway.url + historyPath, { headers: { Authorization: 'Bearer ' + freshApi.bootstrap.api_token } })).json(); assert.deepEqual(reopened.events[0].media_urls.map((item: ConfigObject) => item.mime), formats.map(([mime]) => mime));
    fresh.send({ type: 'message', chat_id: chat, turn_id: 'general:2', content: 'continue' }); await fresh.next('message_accepted'); await fresh.next('turn_end'); assert.equal(requests.length, 2); assert.match(JSON.stringify(requests[1]), /Attachment:/); assert.doesNotMatch(JSON.stringify(requests[1]), /synthetic opaque file bytes/);
    for (const index of [0, 1]) {
      fresh.send({ type: 'fork_chat', source_chat_id: chat, before_user_index: index, request_id: 'general:fork:' + index }); const attached = await fresh.next('attached'), forkKey = 'websocket:' + attached.chat_id; assert.equal(attached.request_id, 'general:fork:' + index);
      const row = await runtime.store.state.read(forkKey); assert.ok(row); const records = row.metadata._ts_gateway_media as ConfigObject | undefined; assert.equal(Object.keys(records ?? {}).length, index ? 5 : 0); for (const value of Object.values(records ?? {})) assert.equal((value as ConfigObject).generation, row.generation);
      const forkHistory = await (await fetch(runtime.gateway.url + '/api/sessions/' + encodeURIComponent(forkKey) + '/webui-thread', { headers: { Authorization: 'Bearer ' + freshApi.bootstrap.api_token } })).json(); assert.equal(forkHistory.events.filter((frame: ConfigObject) => frame.event === 'user_message').length, index); if (index) assert.equal(forkHistory.events[0].media_urls.length, 5);
    }

  } finally { await runtime.close(); await rm(directory, { recursive: true, force: true }); }
});
