import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { WebSocket, WebSocketServer } from 'ws';
import { createServer, request as requestHttp } from 'node:http';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, mkdir, readFile, readlink, readdir, rename, rm, writeFile, chmod, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OAuthFixture } from './provider-oauth-fixture.ts';
import { MemoryJournal } from '../src/agent/memory-journal.ts';
import { providerProxyFixture } from './provider-proxy-fixture.ts';
import { awsEvent } from './provider-native-frames.ts';
import type { ConfigObject } from '../src/config/decoder.ts';
const checkout = fileURLToPath(new URL('../../../', import.meta.url));
async function command(executable: string, args: string[], environment?: NodeJS.ProcessEnv, stdin?: string): Promise<string> {
  const child = spawn(executable, args, { cwd: checkout, env: environment }); if (stdin !== undefined) child.stdin.end(stdin); let output = '', errors = '';
  child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); const [status] = await once(child, 'close'); assert.equal(status, 0, output + errors); return output;
}
function launch(entry: string, profile: string, directory: string, port?: number): { child: ChildProcessWithoutNullStreams; ready: Promise<ConfigObject>; diagnostics(): string } {
  const child = spawn(entry, ['gateway', '--runtime', 'typescript', '--pilot-profile', profile, '--foreground', ...(port ? ['--port', String(port)] : [])], { cwd: directory, env: { HOME: directory, PATH: '', LANG: 'C.UTF-8' } }); let output = '', errors = '';
  child.stderr.on('data', bytes => { errors += bytes; });
  const ready = new Promise<ConfigObject>((resolve, reject) => { const timeout = setTimeout(() => reject(new Error('installed readiness timeout: ' + output + errors)), 45000); child.stdout.on('data', bytes => { output += bytes; for (const line of output.split('\n')) { try { const value = JSON.parse(line); if (value.ready === true) { clearTimeout(timeout); resolve(value); return; } } catch {} } }); child.once('close', status => { clearTimeout(timeout); reject(new Error('installed gateway exited before readiness: ' + status + '\n' + output + errors)); }); });
  return { child, ready, diagnostics: () => output + errors };
}
async function stop(child: ChildProcessWithoutNullStreams): Promise<void> { if (child.exitCode !== null || child.signalCode !== null) return; const closed = once(child, 'close'); child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 15000); try { const [status] = await closed; assert.equal(status, 0); } finally { clearTimeout(timer); } }

test('actual offline wheel installs an explicit private pilot with pinned local assets, independent identity, lease and tamper refusal', { timeout: 180000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-stage5-installed-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const installation = join(directory, 'installation'), source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') };
  for (const path of Object.values(source)) await mkdir(path, { mode: 0o700 });
  const provider = createServer((_request, response) => { response.writeHead(500); response.end('unexpected model execution'); }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); t.after(() => { provider.closeAllConnections(); provider.close(); }); const address = provider.address(); assert.ok(address && typeof address !== 'string');
  await writeFile(join(source.configRoot, 'config.json'), JSON.stringify({ agents: { defaults: { workspace: source.workspaceRoot } }, tools: { exec: { enable: false }, web: { enable: false } } }));
  const services = join(directory, 'services.json'); await writeFile(services, JSON.stringify({ providers: [{ providerBase: `http://127.0.0.1:${address.port}/v1`, apiKey: 'SYNTHETIC_INSTALLED_KEY' }], httpOrigins: [] }), { mode: 0o600 });
  await command(join(checkout, '.venv/bin/python'), [join(checkout, 'scripts/install_ts_gateway_pilot.py'), '--destination', installation, '--node', process.execPath]);
  const python = join(installation, 'python-env/bin/python'), profile = join(directory, 'pilot/pilot.json');
  await command(python, ['-IB', '-m', 'nanobot.cli.typescript_pilot_profile', '--source-config', source.configRoot, '--source-state', source.stateRoot, '--source-workspace', source.workspaceRoot, '--destination', join(directory, 'pilot'), '--services', services, '--model', 'synthetic-model', '--provenance', 'synthetic-fixture', '--source-stopped'], { HOME: directory, PATH: '', LANG: 'C.UTF-8' });
  const manifest = JSON.parse(await readFile(join(installation, 'installation.json'), 'utf8'));
  assert.ok(manifest.wheel.endsWith('.whl')); assert.equal(manifest.tui.sha256, createHash('sha256').update(await readFile(join(installation, 'nanobot-tui'))).digest('hex'));
  assert.match(await command(python, ['-IB', '-c', 'import nanobot,importlib.metadata;print(nanobot.__file__);print(importlib.metadata.version("nanobot-ai"))'], { HOME: directory, PATH: '', LANG: 'C.UTF-8' }), new RegExp(installation + '/python/nanobot'));
  const first = launch(join(installation, 'nanobot'), profile, directory); t.after(() => stop(first.child)); const ready = await first.ready;
  assert.equal(await readlink(`/proc/${first.child.pid}/exe`), join(installation, 'node'));
  const descriptors = await Promise.all((await readdir(`/proc/${first.child.pid}/fd`)).map(name => readlink(`/proc/${first.child.pid}/fd/${name}`).catch(() => ''))); assert.ok(descriptors.some(path => path.includes('/.nanobot/updates/data-locks/')));
  const url = String(ready.url), config = JSON.parse(await readFile(join(directory, 'pilot/config/config.json'), 'utf8')), secret = config.channels.websocket.tokenIssueSecret;
  assert.equal((await fetch(url + '/webui/bootstrap')).status, 401);
  const bootstrap = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + secret } })).json();
  assert.deepEqual(bootstrap.terminal.webui.capabilities, ['webui.core.v1', 'webui.attachments.binary.v1', 'webui.provider-protocols.v1']);
  const versionResponse = await fetch(url + '/api/settings/version-check?channel_status=1', { headers: { Authorization: 'Bearer ' + bootstrap.api_token } }); assert.equal(versionResponse.status, 200); assert.equal((await versionResponse.json()).releaseStatus.state, 'unavailable');
  assert.equal(await (await fetch(url + '/')).text(), await readFile(join(installation, 'python/nanobot/web/dist/index.html'), 'utf8'));
  const competing = spawn(join(installation, 'nanobot'), ['gateway', '--runtime', 'typescript', '--pilot-profile', profile], { env: { HOME: directory, PATH: '', LANG: 'C.UTF-8' } }); let conflict = ''; competing.stderr.on('data', bytes => { conflict += bytes; }); const [status] = await once(competing, 'close'); assert.notEqual(status, 0, conflict);
  await stop(first.child);
  const second = launch(join(installation, 'nanobot'), profile, directory); t.after(() => stop(second.child)); const restarted = await second.ready; assert.notEqual((restarted.terminal as ConfigObject).gatewayId, (ready.terminal as ConfigObject).gatewayId);
  assert.equal((await fetch(String(restarted.url) + '/api/sessions', { headers: { Authorization: 'Bearer ' + bootstrap.api_token } })).status, 401); const killed = once(second.child, 'close'); second.child.kill('SIGKILL'); await killed;
  const third = launch(join(installation, 'nanobot'), profile, directory); t.after(() => stop(third.child)); await third.ready; await stop(third.child);
  const asset = join(installation, 'python/nanobot/web/dist/index.html'); await chmod(asset, 0o600); await writeFile(asset, 'changed executable asset');
  const altered = launch(join(installation, 'nanobot'), profile, directory); await assert.rejects(altered.ready, /installed pilot payload bytes changed/);
  t.diagnostic('Offline installed same-version wheel, bundled Node and TUI hashes, empty PATH, copied private profile, actual public HTTP, exclusive process lease, restart identity/credential rejection and executable-byte tamper refusal');
});

function driver(executable: string, script: string, input: ConfigObject) {
  const child = spawn(executable, ['-IB', script], { env: { PATH: '/usr/bin:/bin', HOME: String(input.root ?? tmpdir()), LANG: 'C.UTF-8' } });
  let errors = ''; child.stderr.on('data', bytes => { errors += bytes; }); const exit = once(child, 'close');
  const lines = createInterface({ input: child.stdout }), iterator = lines[Symbol.asyncIterator](); child.stdin.write(JSON.stringify(input) + '\n');
  return { child, async next(): Promise<ConfigObject> { const row = await iterator.next(); assert.equal(row.done, false, errors); return JSON.parse(row.value); }, async done() { const [status] = await exit; lines.close(); assert.equal(status, 0, errors); } };
}
function browserDriver(input: ConfigObject) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./gateway-public-browser.mjs', import.meta.url))], { detached: true, env: { PATH: '/usr/bin:/bin', HOME: String(input.browserRoot), LANG: 'C.UTF-8' } }); let errors = ''; child.stderr.on('data', bytes => { errors += bytes; }); const exit = once(child, 'close');
  const lines = createInterface({ input: child.stdout }), iterator = lines[Symbol.asyncIterator](); child.stdin.write(JSON.stringify(input) + '\n');
  return { child, async next(): Promise<ConfigObject> { const row = await iterator.next(); assert.equal(row.done, false, errors); return JSON.parse(row.value); }, async done() { const [status] = await exit; lines.close(); assert.equal(status, 0, errors); } };
}

test('public installed production Chrome and TUI share one execution, recover disconnect and process restart, and use installed local assets over real SSH', { timeout: 360000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-stage5-public-'));
  const installation = join(directory, 'installation'), source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') };
  for (const path of Object.values(source)) await mkdir(path, { mode: 0o700 });
  let calls = 0, dreamCalls = 0, cronCalls = 0, triggerCalls = 0, release: (() => void) | undefined;
  const childRequests = new Map<string, number>();
  let releaseCompletedChild!: () => void;
  const completeChild = new Promise<void>(resolve => { releaseCompletedChild = resolve; });
  const parentReports: string[] = [];
  t.after(releaseCompletedChild);
  const providerPaths: string[] = [], oauthFixture = new OAuthFixture(), codexWires: ConfigObject[] = [];
  const codexSockets = new WebSocketServer({ noServer: true });
  t.after(() => { for (const peer of codexSockets.clients) peer.terminate(); codexSockets.close(); });
  oauthFixture.output = 'synthetic public shared answer';
  const provider = createServer((request, response) => {
    void (async () => {
      if (await oauthFixture.serve(request, response)) return;
      let body = '';
      for await (const bytes of request) body += bytes;
      const parsed = JSON.parse(body), anthropic = request.url === '/v1/messages', bedrock = request.url === '/v1/model/synthetic-model/converse-stream';
      if (String((parsed.messages as ConfigObject[] | undefined)?.find(message => message.role === 'user')?.content ?? '').includes('Conversation History')) {
        dreamCalls++;
        const tools = (parsed.messages as ConfigObject[]).filter(message => message.role === 'tool');
        assert.ok(parsed.tools.some((candidate: { function: { name: string } }) => candidate.function.name === 'read_file'));
        const action = !tools.length ? { name: 'read_file', args: { path: 'memory/history.jsonl', page: 1 } }
          : tools.length === 1 ? { name: 'write_file', args: { path: 'USER.md', content: String(tools[0].content).includes('SYNTHETIC_SCHEDULED') ? 'synthetic scheduled Dream note' : 'synthetic manual Dream note' } } : null;
        const delta = action ? { tool_calls: [{ index: 0, id: 'public-dream-' + dreamCalls, function: { name: action.name, arguments: JSON.stringify(action.args) } }] } : { content: 'synthetic Dream complete' };
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: action ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
        return;
      }
      const last = (parsed.messages as ConfigObject[] | undefined)?.at(-1);
      const content = String(last?.content ?? '');
      if (content === 'Start the installed fixture subagents' || typeof last?.tool_call_id === 'string' && last.tool_call_id.startsWith('installed_child_')) {
        const create = content === 'Start the installed fixture subagents';
        const labels = ['completed', 'cancellable', 'restart'];
        const delta = create ? { tool_calls: labels.map((label, index) => ({ index, id: 'installed_child_' + index, type: 'function',
          function: { name: 'subagent', arguments: JSON.stringify({ action: 'create', task: 'Installed ' + label + ' child task', label: 'Installed ' + label + ' child' }) } })) }
          : { content: 'Installed parent delegated three tasks' };
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: create ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
        return;
      }
      if (last?.role === 'system' && content.startsWith('[Subagent')) {
        assert.match(content, /This is an automated task report/u);
        assert.equal(parsed.tools, undefined);
        const completed = content.includes('Installed subagent finding');
        parentReports.push(completed ? 'complete' : 'cancelled');
        const text = completed ? 'Installed parent summarized the child finding' : 'Installed parent noted the cancelled work';
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end('data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
        return;
      }
      if (/^Installed (?:completed|cancellable|restart) child task$/u.test(content)) {
        assert.match(String(parsed.messages[0].content), /# Subagent/u);
        childRequests.set(content, (childRequests.get(content) ?? 0) + 1);
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (content.includes('completed')) {
          await completeChild;
          response.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Installed subagent finding' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
        } else response.write('data: {"choices":[{"delta":{"content":"Installed partial child activity"},"finish_reason":null}]}\n\n');
        return;
      }
      const creatingCron = content.includes('Create an installed synthetic reminder');
      const runningCron = content.includes('The scheduled time has arrived.') && content.includes('Installed synthetic task');
      if (content.includes('Installed local delivery from stdin')) {
        triggerCalls++;
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Installed local trigger result' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
        return;
      }
      if (creatingCron || runningCron || last?.tool_call_id === 'publiccron1') {
        if (creatingCron) assert.match(content, /Automations creation interface/u);
        if (runningCron) cronCalls++;
        const delta = creatingCron ? { tool_calls: [{ index: 0, id: 'publiccron1', function: { name: 'cron', arguments: JSON.stringify({
          action: 'add', name: 'Installed fixture reminder', message: 'Installed synthetic task', cron_expr: '5 9 * * MON', tz: 'America/Vancouver',
        }) } }] } : { content: runningCron ? 'Installed scheduled result' : 'Installed fixture created' };
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: creatingCron ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
        return;
      }
      assert.match(JSON.stringify(parsed.messages), /synthetic public browser input/);
      assert.equal(anthropic ? request.headers['x-api-key'] : request.headers.authorization, anthropic ? 'SYNTHETIC_PUBLIC_KEY' : 'Bearer SYNTHETIC_PUBLIC_KEY');
      providerPaths.push(request.url!); calls++;
      if (bedrock) {
        response.writeHead(200, { 'Content-Type': 'application/vnd.amazon.eventstream' });
        response.write(awsEvent('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'synthetic public shared answer' } }));
        response.write(awsEvent('messageStop', { stopReason: 'end_turn' }));
        response.write(awsEvent('metadata', { usage: { inputTokens: 1, outputTokens: 1 } }));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (event: ConfigObject) => response.write(`data: ${JSON.stringify(event)}\n\n`);
      if (anthropic) {
        assert.equal(parsed.stream, true);
        send({ type: 'message_start', message: { usage: { input_tokens: 1 } } });
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'synthetic public shared answer' } });
        send({ type: 'content_block_stop', index: 0 });
        send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
        send({ type: 'message_stop' });
        return;
      }
      send({ choices: [{ index: 0, delta: { content: 'synthetic public shared ans' }, finish_reason: null }] });
      const keepalive = setInterval(() => send({ choices: [{ index: 0, delta: {}, finish_reason: null }] }), 500);
      response.once('close', () => clearInterval(keepalive));
      release = () => {
        clearInterval(keepalive);
        send({ choices: [{ index: 0, delta: { content: 'wer' }, finish_reason: null }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        response.end('data: [DONE]\n\n');
      };
    })().catch(error => response.destroy(error));
  });
  provider.on('upgrade', (request, networkSocket, head) => {
    assert.equal(request.url, '/openai_codex/backend-api/codex/responses');
    assert.equal(request.headers.authorization, 'Bearer SYN_ACCESS_openai_codex_1');
    assert.equal(request.headers['openai-beta'], 'responses_websockets=2026-02-06');
    codexSockets.handleUpgrade(request, networkSocket, head, peer => {
      peer.on('message', data => {
        const frame = JSON.parse(data.toString());
        codexWires.push(frame);
        const text = 'synthetic public shared answer';
        assert.equal(frame.type, 'response.create');
        assert.match(JSON.stringify(frame.input), /synthetic public browser input/u);
        peer.send(JSON.stringify({ type: 'response.output_text.delta', delta: text }));
        peer.send(JSON.stringify({ type: 'response.completed', response: {
          status: 'completed', id: 'private-ws-id', output: [{ type: 'reasoning', encrypted_content: 'PRIVATE_SYNTHETIC_CODEX_STATE' }, { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
        } }));
      });
    });
  });
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); t.after(() => { provider.closeAllConnections(); provider.close(); }); const address = provider.address(); assert.ok(address && typeof address !== 'string'); const providerPort = address.port;
  oauthFixture.origin = `http://127.0.0.1:${providerPort}`;
  const proxy = await providerProxyFixture(oauthFixture.origin);
  t.after(() => proxy.close());
  await writeFile(join(source.configRoot, 'config.json'), JSON.stringify({ agents: { defaults: { workspace: source.workspaceRoot } }, tools: { exec: { enable: true }, web: { enable: false } } }));
  const services = join(directory, 'services.json'); await writeFile(services, JSON.stringify({ providers: [{ providerBase: `http://127.0.0.1:${providerPort}/v1`, apiKey: 'SYNTHETIC_PUBLIC_KEY' }], httpOrigins: [], dream: true, cron: true, triggers: true, subagents: true, providerProxy: proxy.url, oauthProviders: [{ provider: 'xai_grok', mockOrigin: oauthFixture.origin }, { provider: 'openai_codex', mockOrigin: oauthFixture.origin }] }), { mode: 0o600 });
  await command(join(checkout, '.venv/bin/python'), [join(checkout, 'scripts/install_ts_gateway_pilot.py'), '--destination', installation, '--node', process.execPath]);
  const python = join(installation, 'python-env/bin/python'), profile = join(directory, 'pilot/pilot.json');
  await command(python, ['-IB', '-m', 'nanobot.cli.typescript_pilot_profile', '--source-config', source.configRoot, '--source-state', source.stateRoot, '--source-workspace', source.workspaceRoot, '--destination', join(directory, 'pilot'), '--services', services, '--model', 'synthetic-model', '--provenance', 'synthetic-fixture', '--source-stopped'], { HOME: directory, PATH: '', LANG: 'C.UTF-8' });
  let backend = launch(join(installation, 'nanobot'), profile, directory); t.after(() => stop(backend.child)); const ready = await backend.ready, url = String(ready.url), port = Number(new URL(url).port);
  const config = JSON.parse(await readFile(join(directory, 'pilot/config/config.json'), 'utf8')), secret = config.channels.websocket.tokenIssueSecret, version = JSON.parse(await readFile(join(installation, 'installation.json'), 'utf8')).version;
  assert.equal(config.channels.websocket.enabled, true); assert.equal(config.channels.websocket.port, port);
  const bootstrap = await (await fetch(url + '/webui/bootstrap', { headers: { 'X-Nanobot-Auth': secret } })).json();
  assert.ok(bootstrap.terminal.webui.capabilities.includes('webui.provider-oauth.v1'));
  assert.ok(bootstrap.terminal.webui.capabilities.includes('webui.dream.v1'));
  assert.ok(bootstrap.terminal.webui.capabilities.includes('webui.automation-chat.v1'));
  assert.ok(bootstrap.terminal.webui.capabilities.includes('webui.automation-execution.v1'));
  assert.ok(bootstrap.terminal.webui.capabilities.includes('webui.subagents.history.v1'));
  await assert.rejects(readFile(join(directory, 'pilot/config/auth/xai.json')), { code: 'ENOENT' });
  const forged = new WebSocket(url.replace('http:', 'ws:') + '/ws?token=' + bootstrap.token + '&terminal_protocol=1&terminal_instance=wrong'); await assert.rejects(once(forged, 'open')); forged.on('error', () => {});
  const fresh = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + secret } })).json(), socket = new WebSocket(url.replace('http:', 'ws:') + '/ws?token=' + fresh.token); const frames: ConfigObject[] = []; socket.on('message', bytes => frames.push(JSON.parse(bytes.toString()))); await once(socket, 'open');
  socket.send(JSON.stringify({ type: 'message', chat_id: 'nonexistent', content: 'must not execute', turn_id: 'public:model-options', model_options: { reasoning_effort: 'high' } }));
  const deadline = Date.now() + 5000; while (!frames.some(frame => frame.turn_id === 'public:model-options')) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 5)); } assert.match(String(frames.find(frame => frame.turn_id === 'public:model-options')?.detail), /model-options/); socket.terminate(); assert.equal(calls, 0);
  const browser = browserDriver({ url, secret, browserRoot: join(directory, 'browser') }); t.after(() => { if (browser.child.exitCode === null) process.kill(-browser.child.pid!, 'SIGTERM'); }); const attached = await browser.next(); assert.equal(attached.stage, 'attach-tui');
  const tui = driver(python, fileURLToPath(new URL('./gateway-public-tui.py', import.meta.url)), { executable: join(installation, 'nanobot-tui'), root: join(directory, 'tui-first'), url, secret, version, chat: attached.chat, workspace: join(directory, 'pilot/workspace') }); t.after(() => tui.child.kill('SIGTERM')); assert.equal((await tui.next()).stage, 'tui-ready'); assert.equal(calls, 1);
  browser.child.stdin.write('{}\n'); assert.equal((await browser.next()).stage, 'disconnected'); release?.(); browser.child.stdin.write('{}\n'); assert.equal((await tui.next()).tui, true); await tui.done();
  assert.equal((await browser.next()).stage, 'restart'); assert.equal(calls, 1);
  async function configureProvider(provider: 'anthropic' | 'bedrock' | 'xai_grok' | 'openai_codex') {
    const auth = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + secret } })).json();
    const before = await (await fetch(url + '/api/settings', { headers: { Authorization: 'Bearer ' + auth.api_token } })).json();
    const peer = new WebSocket(url.replace('http:', 'ws:') + '/ws?token=' + auth.token);
    await once(peer, 'open');
    async function edit(requestId: string, action: string, payload: ConfigObject): Promise<ConfigObject> {
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => { peer.off('message', receive); reject(new Error('installed protocol settings timed out')); }, 5000);
        function receive(bytes: { toString(): string }) {
          const frame = JSON.parse(bytes.toString());
          if (frame.request_id === requestId) { clearTimeout(timeout); peer.off('message', receive); resolve(frame); }
        }
        peer.on('message', receive);
        peer.send(JSON.stringify({ type: 'webui_request', request_id: requestId, action, payload }));
      });
    }
    try {
      if (provider === 'openai_codex') {
        const route = await edit('installed:codex-proxy', 'settings.provider.update', { provider, use_proxy: true });
        assert.equal(route.ok, true, JSON.stringify(route.error));
      }
      if (provider === 'xai_grok' || provider === 'openai_codex') {
        const started = await edit(`installed:oauth-start:${provider}`, 'settings.provider.oauth_login', { provider, remote_browser: true });
        assert.equal(started.ok, true, JSON.stringify(started.error));
        const flow = started.result as ConfigObject;
        assert.equal(flow.status, 'authorization_required');
        const authorization = new URL(String(flow.authorization_url));
        oauthFixture.challenges.set(provider, authorization.searchParams.get('code_challenge')!);
        let response = 'synthetic-code';
        if (provider === 'openai_codex') {
          const callback = new URL(authorization.searchParams.get('redirect_uri')!);
          callback.searchParams.set('state', authorization.searchParams.get('state')!);
          callback.searchParams.set('code', response);
          response = callback.href;
        }
        const connected = await edit(`installed:oauth-complete:${provider}`, 'settings.provider.oauth_complete', { provider, flow_id: flow.flow_id, authorization_response: response });
        assert.equal(connected.ok, true, JSON.stringify(connected.error));
        assert.doesNotMatch(JSON.stringify(connected), /SYN_(?:ACCESS|REFRESH)/u);
      } else {
        const connectionUpdate = await edit(`installed:${provider}-connection`, 'settings.provider.update', { provider, api_base: `http://127.0.0.1:${providerPort}/v1`, api_key: 'SYNTHETIC_PUBLIC_KEY' });
        assert.equal(connectionUpdate.ok, true, JSON.stringify(connectionUpdate.error));
      }
      const updated = await edit(`installed:${provider}-selection`, 'settings.agent.update', { provider });
      assert.equal(updated.ok, true, JSON.stringify(updated.error));
      assert.deepEqual((updated.result as ConfigObject).restart_required_sections, before.restart_required_sections);
      assert.equal(((updated.result as ConfigObject).agent as ConfigObject).resolved_provider, provider);
    } finally { peer.terminate(); }
  }
  await configureProvider('anthropic');
  assert.equal(calls, 1);
  await stop(backend.child); backend = launch(join(installation, 'nanobot'), profile, directory, port); const restarted = await backend.ready;
  assert.notEqual((restarted.terminal as ConfigObject).gatewayId, (ready.terminal as ConfigObject).gatewayId); assert.equal((await fetch(url + '/api/settings', { headers: { Authorization: 'Bearer ' + fresh.api_token } })).status, 401);
  browser.child.stdin.end('{}\n'); const browserResult = await browser.next(); assert.equal(browserResult.browser, true); await browser.done();
  const resume = driver(python, fileURLToPath(new URL('./gateway-public-tui.py', import.meta.url)), { executable: join(installation, 'nanobot-tui'), root: join(directory, 'tui-resume'), url, secret, version, chat: attached.chat, workspace: join(directory, 'pilot/workspace') }); t.after(() => resume.child.kill('SIGTERM')); await resume.next(); assert.equal((await resume.next()).tui, true); await resume.done(); assert.equal(calls, 1);
  const clientInstallation = join(directory, 'client-installation'); await command(join(checkout, '.venv/bin/python'), [join(checkout, 'scripts/install_ts_gateway_pilot.py'), '--destination', clientInstallation, '--node', process.execPath]);
  const clientPython = join(clientInstallation, 'python-env/bin/python');
  const installedIndex = join(installation, 'python/nanobot/web/dist/index.html'), originalIndex = await readFile(installedIndex);
  await writeFile(installedIndex, 'REMOTE_EXECUTABLE_MUST_NOT_RUN');
  const remote = driver(clientPython, fileURLToPath(new URL('./gateway-public-remote.py', import.meta.url)), { root: join(directory, 'remote-client'), port, secret }); t.after(() => remote.child.kill('SIGKILL')); const connection = await remote.next(); assert.equal(connection.stage, 'remote-ready');
  assert.equal(await (await fetch(String(connection.url) + '/')).text(), await readFile(join(clientInstallation, 'python/nanobot/web/dist/index.html'), 'utf8'));
  const remoteBoot = await (await fetch(String(connection.url) + '/webui/bootstrap', { headers: { 'X-Nanobot-Auth': String(connection.secret) } })).json(); assert.ok(remoteBoot.api_token);
  assert.equal((await fetch(String(connection.url) + '/api/remote-instances', { headers: { Authorization: 'Bearer ' + remoteBoot.api_token } })).status, 403);
  const remoteBrowser = browserDriver({ url: connection.url, secret: connection.secret, browserRoot: join(directory, 'remote-browser'), remote: true }); t.after(() => remoteBrowser.child.exitCode === null && process.kill(-remoteBrowser.child.pid!, 'SIGTERM')); const remoteResult = await remoteBrowser.next(); assert.equal(remoteResult.productionAssets, true); await remoteBrowser.done(); assert.equal(calls, 2);
  const remoteTui = driver(clientPython, fileURLToPath(new URL('./gateway-public-tui.py', import.meta.url)), { executable: join(clientInstallation, 'nanobot-tui'), root: join(directory, 'remote-tui'), url: connection.url, secret: connection.secret, version, chat: remoteResult.chat, workspace: join(directory, 'pilot/workspace') }); t.after(() => remoteTui.child.kill('SIGTERM')); await remoteTui.next(); assert.equal((await remoteTui.next()).tui, true); await remoteTui.done(); assert.equal(calls, 2);
  await configureProvider('bedrock');
  const bedrockBrowser = browserDriver({ url: connection.url, secret: connection.secret, browserRoot: join(directory, 'bedrock-browser'), remote: true });
  t.after(() => bedrockBrowser.child.exitCode === null && process.kill(-bedrockBrowser.child.pid!, 'SIGTERM'));
  const bedrockResult = await bedrockBrowser.next();
  assert.equal(bedrockResult.productionAssets, true);
  await bedrockBrowser.done();
  const bedrockTui = driver(clientPython, fileURLToPath(new URL('./gateway-public-tui.py', import.meta.url)), { executable: join(clientInstallation, 'nanobot-tui'), root: join(directory, 'bedrock-tui'), url: connection.url, secret: connection.secret, version, chat: bedrockResult.chat, workspace: join(directory, 'pilot/workspace') });
  t.after(() => bedrockTui.child.kill('SIGTERM'));
  await bedrockTui.next();
  assert.equal((await bedrockTui.next()).tui, true);
  await bedrockTui.done();
  assert.equal(calls, 3);
  assert.deepEqual(providerPaths, ['/v1/chat/completions', '/v1/messages', '/v1/model/synthetic-model/converse-stream']);
  await configureProvider('xai_grok');
  const oauthBrowser = browserDriver({ url: connection.url, secret: connection.secret, browserRoot: join(directory, 'oauth-browser'), remote: true });
  t.after(() => oauthBrowser.child.exitCode === null && process.kill(-oauthBrowser.child.pid!, 'SIGTERM'));
  const oauthResult = await oauthBrowser.next();
  assert.equal(oauthResult.productionAssets, true);
  await oauthBrowser.done();
  const oauthTui = driver(clientPython, fileURLToPath(new URL('./gateway-public-tui.py', import.meta.url)), { executable: join(clientInstallation, 'nanobot-tui'), root: join(directory, 'oauth-tui'), url: connection.url, secret: connection.secret, version, chat: oauthResult.chat, workspace: join(directory, 'pilot/workspace') });
  t.after(() => oauthTui.child.kill('SIGTERM'));
  await oauthTui.next();
  assert.equal((await oauthTui.next()).tui, true);
  await oauthTui.done();
  assert.equal(oauthFixture.models.length, 1);
  assert.equal(oauthFixture.models[0].auth, 'Bearer SYN_ACCESS_xai_grok_1');
  assert.equal(oauthFixture.refreshes.get('xai_grok'), 1);
  await configureProvider('openai_codex');
  const codexBrowser = browserDriver({ url: connection.url, secret: connection.secret, browserRoot: join(directory, 'codex-browser'), remote: true });
  t.after(() => codexBrowser.child.exitCode === null && process.kill(-codexBrowser.child.pid!, 'SIGTERM'));
  const codexResult = await codexBrowser.next();
  assert.equal(codexResult.productionAssets, true);
  await codexBrowser.done();
  assert.equal(codexWires.length, 1);
  assert.equal(oauthFixture.refreshes.get('openai_codex'), 1);
  assert.deepEqual(proxy.paths.map(record => [record.path, record.upgrade]), [
    ['/openai_codex/oauth/token', false], ['/openai_codex/oauth/token', false], ['/openai_codex/backend-api/codex/responses', true],
  ]);
  const codexHistory = await (await fetch(String(connection.url) + '/api/sessions/' + encodeURIComponent('websocket:' + String(codexResult.chat)) + '/webui-thread', { headers: { Authorization: 'Bearer ' + remoteBoot.api_token } })).json();
  assert.match(JSON.stringify(codexHistory), /synthetic public shared answer/u);
  assert.doesNotMatch(JSON.stringify(codexHistory), /PRIVATE_SYNTHETIC_CODEX_STATE/u);
  remote.child.stdin.end('{}\n'); await remote.done();
  await writeFile(installedIndex, originalIndex);
  const dreamBrowser = browserDriver({ url, secret, browserRoot: join(directory, 'dream-browser-settings'), dreamSettings: true });
  t.after(() => dreamBrowser.child.exitCode === null && process.kill(-dreamBrowser.child.pid!, 'SIGTERM'));
  assert.deepEqual(await dreamBrowser.next(), { dreamToggle: true, restoredAfterReload: true, restartRequired: true });
  await dreamBrowser.done();
  await stop(backend.child);

  const workspace = join(directory, 'pilot/workspace'), stateRoot = join(directory, 'pilot/state');
  const configPath = join(directory, 'pilot/config/config.json');
  const draft = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(draft.agents.defaults.dream.enabled, true);
  draft.agents.defaults.provider = 'openai';
  draft.agents.defaults.model = 'synthetic-model';
  draft.agents.defaults.modelPreset = null;
  await writeFile(configPath, JSON.stringify(draft));
  const notes = join(workspace, 'USER.md'), cursor = join(workspace, 'memory/.dream_cursor');
  async function appendDreamInput(text: string) {
    const journal = await MemoryJournal.open(workspace, { allowedRoot: workspace, stateDirectory: stateRoot });
    try { await journal.append(text); } finally { await journal.close(); }
  }
  await appendDreamInput('SYNTHETIC_MANUAL pilot Dream history');
  backend = launch(join(installation, 'nanobot'), profile, directory, port);
  await backend.ready;
  const dreamTui = driver(python, fileURLToPath(new URL('./gateway-public-tui.py', import.meta.url)), { executable: join(installation, 'nanobot-tui'), root: join(directory, 'tui-dream'), url, secret, version, chat: attached.chat, workspace, dream: true });
  t.after(() => dreamTui.child.kill('SIGTERM'));
  assert.equal((await dreamTui.next()).stage, 'tui-ready');
  assert.equal((await dreamTui.next()).dream, true);
  await dreamTui.done();
  assert.equal(await readFile(notes, 'utf8'), 'synthetic manual Dream note');
  assert.equal(await readFile(cursor, 'utf8'), '1');
  assert.equal(dreamCalls, 3);
  await stop(backend.child);

  draft.agents.defaults.dream.cron = '* * * * * *';
  await writeFile(configPath, JSON.stringify(draft));
  await appendDreamInput('SYNTHETIC_SCHEDULED pilot Dream history');
  backend = launch(join(installation, 'nanobot'), profile, directory, port);
  await backend.ready;
  const scheduledDeadline = Date.now() + 12000;
  while ((await readFile(cursor, 'utf8')) !== '2') {
    assert.ok(Date.now() < scheduledDeadline, 'installed Dream timer did not consume pending history');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(await readFile(notes, 'utf8'), 'synthetic scheduled Dream note');
  assert.equal(dreamCalls, 6);
  const dreamAuth = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + secret } })).json();
  const dreamPeer = new WebSocket(url.replace('http:', 'ws:') + '/ws?token=' + dreamAuth.token), dreamFrames: ConfigObject[] = [];
  t.after(() => dreamPeer.terminate());
  dreamPeer.on('message', bytes => dreamFrames.push(JSON.parse(bytes.toString())));
  await once(dreamPeer, 'open');
  const dreamThread = await (await fetch(url + '/api/sessions/' + encodeURIComponent('websocket:' + String(attached.chat)) + '/webui-thread', { headers: { Authorization: 'Bearer ' + dreamAuth.api_token } })).json();
  assert.match(JSON.stringify(dreamThread), /Dreaming|Dream completed/u);
  async function dreamCommand(command: string, id: string) {
    dreamPeer.send(JSON.stringify({ type: 'message', content: command, chat_id: attached.chat, turn_id: id, webui: true }));
    const deadline = Date.now() + 5000;
    while (!dreamFrames.some(frame => frame.event === 'turn_end' && frame.turn_id === id)) {
      assert.ok(Date.now() < deadline, JSON.stringify(dreamFrames));
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return String(dreamFrames.find(frame => frame.event === 'message' && frame.turn_id === id)?.text);
  }
  const log = await dreamCommand('/dream-log', 'installed:dream-log');
  assert.match(log, /synthetic scheduled Dream note/u);
  const revision = /[a-f0-9]{64}/u.exec(log)?.[0];
  assert.ok(revision);
  assert.match(await dreamCommand('/dream-restore ' + revision, 'installed:dream-restore'), /Restored Dream memory/u);
  assert.equal(await readFile(notes, 'utf8'), 'synthetic manual Dream note');
  assert.equal(await readFile(cursor, 'utf8'), '2');
  const cronBrowser = browserDriver({ url, secret, browserRoot: join(directory, 'cron-browser'), cronSettings: true });
  t.after(() => cronBrowser.child.exitCode === null && process.kill(-cronBrowser.child.pid!, 'SIGTERM'));
  const cronResult = await cronBrowser.next();
  assert.equal(cronResult.cronCreated, true);
  assert.equal(cronResult.cronRunRequested, true);
  await cronBrowser.done();
  const cronDeadline = Date.now() + 8000;
  const authHeaders = { Authorization: 'Bearer ' + dreamAuth.api_token };
  let audited: ConfigObject | undefined;
  while (!audited) {
    const payload = await (await fetch(url + '/api/webui/automations', { headers: authHeaders })).json();
    audited = (payload.jobs as ConfigObject[]).find(job => job.id === cronResult.job && (job.state as ConfigObject).last_status === 'ok');
    assert.ok(Date.now() < cronDeadline);
    if (!audited) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(cronCalls, 1);
  assert.equal((audited.schedule as ConfigObject).tz, 'America/Vancouver');
  const resultQuery = new URLSearchParams({ id: String(audited.id), run_at_ms: String((audited.state as ConfigObject).last_run_at_ms) });
  assert.deepEqual(await (await fetch(url + '/api/webui/automations/result?' + resultQuery, { headers: authHeaders })).json(), { response: 'Installed scheduled result' });
  const cronThread = await (await fetch(url + '/api/sessions/' + encodeURIComponent('websocket:' + String(cronResult.chat)) + '/webui-thread', { headers: authHeaders })).json();
  assert.match(JSON.stringify(cronThread), /Installed scheduled result/);
  assert.match(JSON.stringify(cronThread), /"kind":"cron"/);
  const cronTui = driver(python, fileURLToPath(new URL('./gateway-public-tui.py', import.meta.url)), {
    executable: join(installation, 'nanobot-tui'), root: join(directory, 'tui-cron'), url, secret, version,
    chat: cronResult.chat, workspace, expected: 'Installed scheduled result',
  });
  t.after(() => cronTui.child.kill('SIGTERM'));
  assert.equal((await cronTui.next()).stage, 'tui-ready');
  assert.equal((await cronTui.next()).tui, true);
  await cronTui.done();
  assert.equal(cronCalls, 1);

  const createTrigger = driver(python, fileURLToPath(new URL('./gateway-public-tui.py', import.meta.url)), {
    executable: join(installation, 'nanobot-tui'), root: join(directory, 'tui-trigger-create'), url, secret, version,
    chat: cronResult.chat, workspace, trigger: true,
  });
  t.after(() => createTrigger.child.kill('SIGTERM'));
  const trigger = await createTrigger.next();
  assert.match(String(trigger.triggerId), /^trg_[A-Z2-9]{8}$/u);
  assert.equal((await createTrigger.next()).tui, true);
  await createTrigger.done();
  await stop(backend.child);
  const queued = await command(join(installation, 'nanobot'), ['trigger', '--pilot-profile', profile, String(trigger.triggerId)], { HOME: directory, PATH: '', LANG: 'C.UTF-8' }, 'Installed local delivery from stdin');
  assert.match(queued, /Queued trg_[A-Z2-9]{8} \(tdl_[a-f0-9]{24}\)/u);
  assert.equal(triggerCalls, 0);
  backend = launch(join(installation, 'nanobot'), profile, directory, port);
  await backend.ready;
  const triggerAuth = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + secret } })).json();
  const triggerHeaders = { Authorization: 'Bearer ' + triggerAuth.api_token };
  const triggerDeadline = Date.now() + 12000;
  let triggerRow: ConfigObject | undefined;
  while (!triggerRow) {
    const payload = await (await fetch(url + '/api/webui/automations', { headers: triggerHeaders })).json();
    triggerRow = (payload.jobs as ConfigObject[]).find(job => job.id === trigger.triggerId && (job.state as ConfigObject).last_status === 'ok');
    assert.ok(Date.now() < triggerDeadline, 'Installed trigger did not finish');
    if (!triggerRow) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(String((triggerRow.trigger as ConfigObject).command).includes('--pilot-profile'));
  const triggerQuery = new URLSearchParams({ id: String(triggerRow.id), kind: 'local_trigger', run_at_ms: String((triggerRow.state as ConfigObject).last_run_at_ms) });
  assert.deepEqual(await (await fetch(url + '/api/webui/automations/result?' + triggerQuery, { headers: triggerHeaders })).json(), { response: 'Installed local trigger result' });
  const triggerTui = driver(python, fileURLToPath(new URL('./gateway-public-tui.py', import.meta.url)), {
    executable: join(installation, 'nanobot-tui'), root: join(directory, 'tui-trigger-result'), url, secret, version,
    chat: cronResult.chat, workspace, expected: 'Installed local trigger result',
  });
  t.after(() => triggerTui.child.kill('SIGTERM'));
  assert.equal((await triggerTui.next()).stage, 'tui-ready');
  assert.equal((await triggerTui.next()).tui, true);
  await triggerTui.done();
  const triggerBrowser = browserDriver({ url, secret, browserRoot: join(directory, 'trigger-browser'), triggerSettings: true });
  t.after(() => triggerBrowser.child.exitCode === null && process.kill(-triggerBrowser.child.pid!, 'SIGTERM'));
  assert.deepEqual(await triggerBrowser.next(), { triggerListed: true, cliDelivery: true });
  await triggerBrowser.done();
  assert.equal(triggerCalls, 1);

  const subagentBrowser = browserDriver({ url, secret, browserRoot: join(directory, 'subagent-browser'), subagents: true });
  t.after(() => subagentBrowser.child.exitCode === null && process.kill(-subagentBrowser.child.pid!, 'SIGTERM'));
  assert.deepEqual(await subagentBrowser.next(), { stage: 'subagent-parent-idle' });
  releaseCompletedChild();
  const childView = await subagentBrowser.next();
  assert.equal(childView.subagents, true);
  assert.equal(childView.progress, true);
  assert.equal(childView.cancelled, true);
  assert.equal(childView.results, true);
  assert.equal(childView.parentSummary, true);
  assert.equal(parentReports.filter(value => value === 'complete').length, 1);
  await subagentBrowser.done();
  assert.equal(childRequests.size, 3);
  const firstExit = once(backend.child, 'close');
  backend.child.kill('SIGKILL');
  await firstExit;
  backend = launch(join(installation, 'nanobot'), profile, directory, port);
  await backend.ready;
  const childAuth = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + secret } })).json();
  const childHeaders = { Authorization: 'Bearer ' + childAuth.api_token };
  const tasksPath = '/api/sessions/' + encodeURIComponent('websocket:' + String(childView.chat)) + '/subagents';
  const taskList = await (await fetch(url + tasksPath, { headers: childHeaders })).json();
  const taskStates = new Map((taskList.tasks as ConfigObject[]).map(task => [task.task_id, task.state]));
  assert.equal(taskStates.get(childView.completed), 'done');
  assert.equal(taskStates.get(childView.cancelledId), 'cancelled');
  assert.equal(taskStates.get(childView.interrupted), 'interrupted');
  assert.match(String((taskList.tasks as ConfigObject[]).find(task => task.task_id === childView.interrupted)?.result), /Installed partial child activity/);
  assert.deepEqual([...childRequests.values()], [1, 1, 1]);
  assert.equal(parentReports.filter(value => value === 'complete').length, 1);
  const childTui = driver(python, fileURLToPath(new URL('./gateway-public-tui.py', import.meta.url)), {
    executable: join(installation, 'nanobot-tui'), root: join(directory, 'tui-subagent-result'), url, secret, version,
    chat: childView.chat, workspace, expected: 'Installed parent summarized the child finding',
  });
  t.after(() => childTui.child.kill('SIGTERM'));
  assert.equal((await childTui.next()).stage, 'tui-ready');
  assert.equal((await childTui.next()).tui, true);
  await childTui.done();
  await stop(backend.child);
  await rm(directory, { recursive: true, force: true });
  t.diagnostic('Real installed public production Chrome and compiled TUI, two clients/one execution, missed-stream recovery, real Node restart and old credential/identity rejection; real unprivileged synthetic SSH/profile/data proxy with local installed executable assets and both clients, remote credential-manager refusal, no internal WebUI bridge');
});

test('installed external channel runs OneBot through the selected TypeScript gateway and retains the chat after restart', { timeout: 180000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-installed-channels-'));
  const installation = join(directory, 'installation');
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') };
  for (const path of Object.values(source)) await mkdir(path, { mode: 0o700 });
  await writeFile(join(source.configRoot, 'config.json'), JSON.stringify({ agents: { defaults: { workspace: source.workspaceRoot } }, channels: { napcat: { enabled: true, wsUrl: 'ws://wrong.synthetic.invalid', accessToken: 'EXCLUDED_SOURCE_KEY' } } }));
  const calls: ConfigObject[][] = [], deliveries: ConfigObject[] = [];
  let weixinPolls = 0, qrAttempts = 0, outOfScopeRequests = 0;
  const otherEndpoint = createServer((_request, response) => {
    outOfScopeRequests++;
    response.end(JSON.stringify({ status: 'confirmed', bot_token: 'SYNTHETIC_OUT_OF_SCOPE_TOKEN' }));
  });
  otherEndpoint.listen(0, '127.0.0.1');
  await once(otherEndpoint, 'listening');
  const otherAddress = otherEndpoint.address();
  assert.ok(otherAddress && typeof otherAddress === 'object');
  const otherOrigin = 'http://127.0.0.1:' + otherAddress.port;
  const server = createServer(async (request, response) => {
    if (request.url?.startsWith('/ilink/bot/')) {
      response.setHeader('Content-Type', 'application/json');
      if (request.url.startsWith('/ilink/bot/get_bot_qrcode')) {
        return response.end(JSON.stringify({ qrcode: String(++qrAttempts), qrcode_img_content: `http://${request.headers.host}/synthetic-qr` }));
      }
      if (request.url.startsWith('/ilink/bot/get_qrcode_status')) {
        const id = new URL(request.url, 'http://127.0.0.1').searchParams.get('qrcode');
        if (id === '1') return response.end(JSON.stringify({ status: 'scaned_but_redirect', redirect_host: otherOrigin }));
        if (id === '2') return response.end(JSON.stringify({ status: 'confirmed', bot_token: 'SYNTHETIC_OUT_OF_SCOPE_TOKEN', baseurl: otherOrigin }));
        if (id === '3') {
          response.writeHead(307, { Location: otherOrigin + '/qr-redirect' });
          return response.end();
        }
        return response.end(JSON.stringify({ status: 'confirmed', bot_token: 'SYNTHETIC_LINKED_TOKEN', ilink_user_id: 'synthetic-linked-user' }));
      }
      if (request.url === '/ilink/bot/getupdates') {
        if (request.headers.authorization === 'Bearer SYNTHETIC_LINKED_TOKEN') weixinPolls++;
        await new Promise(resolve => setTimeout(resolve, 100));
        return response.end(JSON.stringify({ ret: 0, get_updates_buf: 'synthetic-cursor', msgs: [] }));
      }
      return response.end('{"ret":0}');
    }
    assert.equal(request.url, '/v1/chat/completions');
    let text = '';
    for await (const data of request) text += data;
    const wire = JSON.parse(text);
    calls.push(wire.messages);
    const input = String(wire.messages.at(-1)?.content);
    if (input.includes('Schedule a fixture notice') || input.includes('Schedule an uncertain notice')) {
      assert.ok(wire.tools.some((tool: { function: { name: string } }) => tool.function.name === 'cron'));
      const toolCall = { id: 'installed-cron-call-' + calls.length, type: 'function', function: { name: 'cron', arguments: JSON.stringify({
        action: 'add', name: 'Installed OneBot notification', message: input.includes('uncertain') ? 'Send an uncertain scheduled notification' : 'Send the isolated scheduled notification', at: new Date(Date.now() + 4500).toISOString(),
      }) } };
      if (wire.stream) {
        response.setHeader('Content-Type', 'text/event-stream');
        return response.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, ...toolCall }] }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
      }
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [toolCall] }, finish_reason: 'tool_calls' }] }));
    }
    const content = input.includes('The scheduled time has arrived.') ? input.includes('uncertain') ? 'Unconfirmed OneBot notice' : 'Scheduled OneBot notice'
      : wire.messages.at(-1)?.role === 'tool' ? 'Created installed external reminder' : 'Installed external reply ' + calls.length;
    if (wire.stream) {
      response.setHeader('Content-Type', 'text/event-stream');
      response.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    } else {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    }
  });
  const broker = new WebSocketServer({ server, path: '/onebot' });
  const connections: WebSocket[] = [];
  broker.on('connection', (socket, request) => {
    assert.equal(request.headers.authorization, 'Bearer SYNTHETIC_ONEBOT_TOKEN');
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString());
      if (frame.action === 'get_login_info') {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 999, nickname: 'fixture' }, echo: frame.echo }));
        connections.push(socket);
      } else if (frame.action === 'send_msg') {
        deliveries.push(frame.params);
        const uncertain = JSON.stringify(frame.params.message).includes('Unconfirmed OneBot notice');
        socket.send(JSON.stringify({ status: uncertain ? 'failed' : 'ok', retcode: uncertain ? 1200 : 0, data: { message_id: 2000 + deliveries.length }, echo: frame.echo }));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const services = join(directory, 'services.json');
  await writeFile(services, JSON.stringify({ providers: [{ providerBase: `http://127.0.0.1:${address.port}/v1`, apiKey: 'SYNTHETIC_PROVIDER_KEY' }], httpOrigins: [], cron: true, channelDelivery: true, channelConnect: ['weixin'], channels: {
    napcat: { enabled: true, wsUrl: `ws://127.0.0.1:${address.port}/onebot`, accessToken: 'SYNTHETIC_ONEBOT_TOKEN', allowFrom: ['42'] },
    weixin: { enabled: false, baseUrl: `http://127.0.0.1:${address.port}`, cdnBaseUrl: `http://127.0.0.1:${address.port}/cdn`, token: 'SYNTHETIC_INITIAL_TOKEN', allowFrom: ['synthetic-linked-user'] },
  } }), { mode: 0o600 });
  let gateway: ReturnType<typeof launch> | undefined;
  const waitFor = async <T>(read: () => T | undefined): Promise<T> => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const value = read();
      if (value !== undefined) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const runs = await readdir(join(directory, 'pilot/config/cron/runs')).catch(() => []);
    const results = await Promise.all(runs.filter(name => /^[a-f0-9]+\.json$/u.test(name)).map(async name => {
      const value = JSON.parse(await readFile(join(directory, 'pilot/config/cron/runs', name), 'utf8'));
      return { status: value.status, error: value.error, response: value.response, prompt: value.prompt_vars };
    }));
    assert.fail('Missing OneBot exchange. ' + JSON.stringify({ results, deliveries, calls: calls.map(messages => messages.at(-1)) }) + gateway?.diagnostics());
  };
  const input = (socket: WebSocket, user: number, id: number, text: string) => socket.send(JSON.stringify({
    post_type: 'message', message_type: 'private', user_id: user, self_id: 999, message_id: id, message: [{ type: 'text', data: { text } }],
  }));
  try {
    await command(join(checkout, '.venv/bin/python'), [join(checkout, 'scripts/install_ts_gateway_pilot.py'), '--destination', installation, '--node', process.execPath]);
    const python = join(installation, 'python-env/bin/python'), profile = join(directory, 'pilot/pilot.json'), entry = join(installation, 'nanobot');
    await command(python, ['-IB', '-m', 'nanobot.cli.typescript_pilot_profile', '--source-config', source.configRoot, '--source-state', source.stateRoot, '--source-workspace', source.workspaceRoot, '--destination', join(directory, 'pilot'), '--services', services, '--model', 'installed-channel-model', '--provenance', 'synthetic-fixture', '--source-stopped'], { HOME: directory, PATH: '', LANG: 'C.UTF-8' });
    gateway = launch(entry, profile, directory);
    const ready = await gateway.ready, one = await waitFor(() => connections[0]);
    input(one, 43, 101, 'Denied fixture input');
    input(one, 42, 102, 'First installed input');
    assert.equal((await waitFor(() => deliveries[0])).user_id, 42);
    assert.equal(deliveries.length, 1);
    assert.equal(calls.length, 1);
    input(one, 42, 102, 'First installed input');
    input(one, 42, 103, '/model');
    const modelReceipt = await waitFor(() => deliveries[1]);
    assert.match(JSON.stringify(modelReceipt.message), /installed-channel-model/);
    assert.equal(calls.length, 1);
    const config = JSON.parse(await readFile(join(directory, 'pilot/config/config.json'), 'utf8'));
    const auth = await (await fetch(String(ready.url) + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + config.channels.websocket.tokenIssueSecret } })).json();
    const features = await (await fetch(String(ready.url) + '/api/settings/nanobot-features', { headers: { Authorization: 'Bearer ' + auth.api_token } })).json();
    assert.equal(features.features.find((item: ConfigObject) => item.name === 'napcat')?.running, true);
    assert.doesNotMatch(JSON.stringify(features), /SYNTHETIC_ONEBOT_TOKEN|EXCLUDED_SOURCE_KEY/);
    assert.ok(auth.terminal.webui.capabilities.includes('webui.channels.execution.v1'));
    const peer = new WebSocket(String(ready.url).replace('http:', 'ws:') + '/ws?token=' + auth.token);
    await once(peer, 'open');
    let serial = 0;
    async function mutate(action: string, payload: ConfigObject): Promise<ConfigObject> {
      return new Promise((resolve, reject) => {
        const id = 'fixture:' + ++serial;
        const timer = setTimeout(() => { peer.off('message', receive); reject(new Error(action + ' timed out')); }, 12000);
        function receive(bytes: { toString(): string }) {
          const frame = JSON.parse(bytes.toString());
          if (frame.request_id !== id) return;
          clearTimeout(timer);
          peer.off('message', receive);
          resolve(frame);
        }
        peer.on('message', receive);
        peer.send(JSON.stringify({ type: 'webui_request', request_id: id, action, payload }));
      });
    }
    const validated = await mutate('settings.channel.validate', { name: 'napcat', values: {} });
    assert.equal(validated.ok, true, JSON.stringify(validated.error));
    assert.equal((validated.result as ConfigObject).can_enable, true);
    const endpointChange = await mutate('settings.channel.configure', { name: 'napcat', values: { 'channels.napcat.wsUrl': 'ws://127.0.0.1:1' } });
    assert.equal(endpointChange.ok, false);
    assert.equal((endpointChange.error as ConfigObject).status, 403);
    const ungranted = await mutate('settings.channel.enable', { name: 'telegram' });
    assert.equal(ungranted.ok, false);
    assert.equal((ungranted.error as ConfigObject).status, 403);
    const saved = await mutate('settings.channel.configure', { name: 'napcat', values: { 'channels.napcat.allowFrom': '42, 44' } });
    assert.equal(saved.ok, true, JSON.stringify(saved.error));
    const managed = await waitFor(() => connections[1]);
    const disabled = await mutate('settings.channel.disable', { name: 'napcat' });
    assert.equal(disabled.ok, true, JSON.stringify(disabled.error));
    await waitFor(() => managed.readyState === WebSocket.CLOSED ? true : undefined);
    for (let attempt = 0; attempt < 3; attempt++) {
      const qr = await mutate('settings.channel.connect.start', { channel: 'weixin', force: true });
      assert.equal((qr.result as ConfigObject).status, 'pending');
      const refused = await mutate('settings.channel.connect.poll', { channel: 'weixin', session_id: (qr.result as ConfigObject).session_id });
      assert.equal(refused.ok, true, JSON.stringify(refused.error));
      assert.equal((refused.result as ConfigObject).status, 'failed');
      assert.doesNotMatch(JSON.stringify(refused), /SYNTHETIC_OUT_OF_SCOPE_TOKEN/);
    }
    assert.equal(outOfScopeRequests, 0);
    const connect = await mutate('settings.channel.connect.start', { channel: 'weixin', force: true });
    assert.equal(connect.ok, true, JSON.stringify(connect.error));
    assert.equal((connect.result as ConfigObject).status, 'pending');
    const linked = await mutate('settings.channel.connect.poll', { channel: 'weixin', session_id: (connect.result as ConfigObject).session_id });
    assert.equal(linked.ok, true, JSON.stringify(linked.error));
    assert.equal((linked.result as ConfigObject).status, 'succeeded');
    assert.doesNotMatch(JSON.stringify(linked), /SYNTHETIC_LINKED_TOKEN|private_config/);
    await waitFor(() => weixinPolls || undefined);
    peer.close();
    await stop(gateway.child);

    gateway = launch(entry, profile, directory);
    const priorWeixinPolls = weixinPolls;
    const restarted = await gateway.ready;
    await waitFor(() => weixinPolls > priorWeixinPolls ? true : undefined);
    const restartedAuth = await (await fetch(String(restarted.url) + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + config.channels.websocket.tokenIssueSecret } })).json();
    const restartedPeer = new WebSocket(String(restarted.url).replace('http:', 'ws:') + '/ws?token=' + restartedAuth.token);
    await once(restartedPeer, 'open');
    const enabled = new Promise<ConfigObject>(resolve => restartedPeer.on('message', bytes => {
      const frame = JSON.parse(bytes.toString());
      if (frame.request_id === 'fixture:enable-restarted') resolve(frame);
    }));
    restartedPeer.send(JSON.stringify({ type: 'webui_request', request_id: 'fixture:enable-restarted', action: 'settings.channel.enable', payload: { name: 'napcat' } }));
    assert.equal((await enabled).ok, true);
    restartedPeer.close();
    const two = await waitFor(() => connections[2]);
    input(two, 42, 104, 'Second installed input');
    await waitFor(() => deliveries[2]);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].some(item => item.role === 'user' && String(item.content).includes('First installed input')));
    assert.ok(calls[1].some(item => item.role === 'assistant' && item.content === 'Installed external reply 1'));
    input(two, 44, 105, 'Newly allowed installed input');
    assert.equal((await waitFor(() => deliveries[3])).user_id, 44);
    assert.equal(calls.length, 3);
    input(two, 44, 106, 'Schedule a fixture notice');
    const immediate = await waitFor(() => deliveries.find(item => JSON.stringify(item.message).includes('Created installed external reminder')));
    assert.equal(immediate.user_id, 44);
    const notice = await waitFor(() => deliveries.find(item => JSON.stringify(item.message).includes('Scheduled OneBot notice')));
    assert.equal(notice.user_id, 44);
    assert.equal(deliveries.filter(item => JSON.stringify(item.message).includes('Scheduled OneBot notice')).length, 1);
    const auditRoot = join(directory, 'pilot/config/cron/runs');
    async function readAudit(status: string, expected?: string): Promise<ConfigObject> {
      for (let attempt = 0; attempt < 160; attempt++) {
        for (const name of (await readdir(auditRoot)).filter(name => /^[a-f0-9]{32,64}\.json$/u.test(name))) {
          const row = JSON.parse(await readFile(join(auditRoot, name), 'utf8'));
          if (row.status === status && (expected === undefined || row.response === expected)) return row;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail('The scheduled delivery acknowledgement was not audited');
    }
    const audit = await readAudit('ok', 'Scheduled OneBot notice');
    assert.equal(audit.session_key, 'napcat:private:44');
    assert.equal(audit.response, 'Scheduled OneBot notice');
    input(two, 44, 107, 'Schedule an uncertain notice');
    const submitted = await waitFor(() => deliveries.find(item => JSON.stringify(item.message).includes('Unconfirmed OneBot notice')));
    assert.equal(submitted.user_id, 44);
    const failure = await readAudit('error');
    assert.equal(failure.session_key, 'napcat:private:44');
    assert.equal(failure.error, 'The channel did not confirm scheduled delivery');
    assert.equal(deliveries.filter(item => JSON.stringify(item.message).includes('Unconfirmed OneBot notice')).length, 1);

    const browser = browserDriver({ url: restarted.url, secret: config.channels.websocket.tokenIssueSecret, browserRoot: join(directory, 'channels-browser'), channelSettings: true });
    try {
      assert.deepEqual(await browser.next(), { channelControls: true, ungrantedControlBlocked: true });
      await browser.done();
    } finally { if (browser.child.exitCode === null) browser.child.kill('SIGTERM'); }
  } finally {
    if (gateway) await stop(gateway.child);
    for (const socket of broker.clients) socket.terminate();
    await new Promise<void>(resolve => broker.close(() => resolve()));
    server.closeAllConnections();
    otherEndpoint.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => server.close(() => resolve())), new Promise<void>(resolve => otherEndpoint.close(() => resolve()))]);
    await rm(directory, { recursive: true, force: true });
  }
  t.diagnostic('Actual installed CLI and same-version settings mutations, loopback OneBot delivery and staged policy, guarded endpoints, owned synthetic Weixin QR sign-in persisted across restart, bound Cron delivery, and production Chrome controls');
});

for (const mode of ['HTTP', 'proxied SSE', 'OAuth HTTP']) test(`installed MCP runtime uses a granted ${mode} connection in real WebUI turns and settings`, { timeout: 180000 }, async t => {
  const legacy = mode === 'proxied SSE', oauth = mode === 'OAuth HTTP';
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-installed-mcp-'));
  const installation = join(directory, 'installation');
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') };
  for (const path of Object.values(source)) await mkdir(path, { mode: 0o700 });
  await writeFile(join(source.configRoot, 'config.json'), JSON.stringify({ agents: { defaults: { workspace: source.workspaceRoot } } }));
  const mcpPath = legacy ? '/sse' : '/mcp';
  const streams = new Map<string, import('node:http').ServerResponse>();
  let streamSequence = 0, messageRequests = 0, proxyRequests = 0;
  let registrations = 0, exchanges = 0, refreshes = 0;
  let challenge = '', registeredRedirect = '', mcpBearer = 'fixture-mcp-access';
  let initializations = 0, deletions = 0, invocations = 0, deniedRequests = 0, modelCalls = 0;
  const server = createServer(async (request, response) => {
    const requestUrl = new URL(request.url!, 'http://localhost');
    if (oauth && requestUrl.pathname === '/.well-known/oauth-authorization-server') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
        registration_endpoint: origin + '/register', code_challenge_methods_supported: ['S256'] }));
      return;
    }
    if (oauth && requestUrl.pathname === '/authorize') {
      assert.equal(requestUrl.searchParams.get('client_id'), 'fixture-client');
      assert.equal(requestUrl.searchParams.get('resource'), origin + mcpPath);
      assert.equal(requestUrl.searchParams.get('scope'), 'fixture:read');
      assert.equal(requestUrl.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(requestUrl.searchParams.get('redirect_uri'), registeredRedirect);
      challenge = requestUrl.searchParams.get('code_challenge')!;
      const callback = new URL(registeredRedirect);
      callback.search = new URLSearchParams({ state: requestUrl.searchParams.get('state')!, code: 'fixture-code' }).toString();
      response.writeHead(302, { location: callback.href }).end();
      return;
    }
    if (oauth && requestUrl.pathname === '/register') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const registration = JSON.parse(body);
      assert.deepEqual(registration.grant_types, ['authorization_code', 'refresh_token']);
      assert.equal(registration.token_endpoint_auth_method, 'none');
      registeredRedirect = registration.redirect_uris[0];
      assert.match(registeredRedirect, /^http:\/\/127\.0\.0\.1:\d+\/auth\/mcp\/callback$/u);
      registrations++;
      response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ client_id: 'fixture-client' }));
      return;
    }
    if (oauth && requestUrl.pathname === '/token') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const form = new URLSearchParams(body);
      assert.equal(form.get('client_id'), 'fixture-client');
      assert.equal(form.get('resource'), origin + mcpPath);
      if (form.get('grant_type') === 'refresh_token') {
        assert.equal(form.get('refresh_token'), 'fixture-refresh');
        mcpBearer = 'fixture-refreshed-access';
        refreshes++;
      } else {
        assert.equal(form.get('grant_type'), 'authorization_code');
        assert.equal(form.get('code'), 'fixture-code');
        assert.equal(form.get('redirect_uri'), registeredRedirect);
        assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'), challenge);
        exchanges++;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ access_token: mcpBearer, token_type: 'Bearer', refresh_token: 'fixture-refresh', expires_in: refreshes ? 600 : 4 }));
      return;
    }
    if (oauth && requestUrl.pathname === '/mcp') assert.equal(request.headers.authorization, 'Bearer ' + mcpBearer);
    if (legacy && requestUrl.pathname === '/sse') {
      assert.equal(request.method, 'GET');
      const id = String(++streamSequence);
      streams.set(id, response);
      response.once('close', () => { streams.delete(id); deletions++; });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('event: endpoint\r\ndata: /messages?session_id=' + id + '\r\n\r\n');
      return;
    }
    if (request.url === '/denied') { deniedRequests++; response.writeHead(500).end(); return; }
    if (request.url === '/mcp' && request.method === 'DELETE') {
      assert.match(String(request.headers['mcp-session-id']), /^fixture-/);
      deletions++; response.writeHead(204).end(); return;
    }
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const input = JSON.parse(raw);
    if (request.url === '/mcp' || requestUrl.pathname === '/messages') {
      const stream = legacy ? streams.get(requestUrl.searchParams.get('session_id') ?? '') : undefined;
      if (legacy) { assert.ok(stream); messageRequests++; }
      response.setHeader('Content-Type', 'application/json');
      let result;
      if (input.method === 'initialize') {
        initializations++;
        if (!legacy) response.setHeader('Mcp-Session-Id', 'fixture-' + initializations);
        result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
      } else {
        if (!legacy) assert.match(String(request.headers['mcp-session-id']), /^fixture-/);
        if (input.method === 'notifications/initialized') { response.writeHead(202).end(); return; }
        const echoSchema = { type: 'object', required: ['key'], properties: { key: { type: 'string' } }, additionalProperties: false };
        if (input.method === 'tools/list') result = { tools: [{ name: 'echo', inputSchema: echoSchema }, { name: 'excluded', inputSchema: echoSchema }] };
        else {
          assert.equal(input.method, 'tools/call');
          assert.deepEqual(input.params, { name: 'echo', arguments: { key: 'fixture-key' } });
          invocations++;
          result = { content: [{ type: 'text', text: 'Local tool receipt ' + input.params.arguments.key }] };
        }
      }
      const reply = JSON.stringify({ jsonrpc: '2.0', id: input.id, result });
      if (stream) {
        response.writeHead(202).end();
        stream.write('event: message\ndata: ' + reply + '\n\n');
      } else response.end(reply);
      return;
    }
    assert.equal(request.url, '/v1/chat/completions');
    const mcpNames = (input.tools as { function: { name: string } }[]).map(row => row.function.name).filter(name => name.startsWith('mcp_'));
    assert.deepEqual(mcpNames, ['mcp_fixture_echo']);
    modelCalls++;
    const last = input.messages.at(-1), receipt = last.role === 'tool';
    if (receipt) assert.match(String(last.content), /Local tool receipt fixture-key/);
    else assert.match(JSON.stringify(input.messages), /Selected MCP servers: fixture/);
    const tool = { id: 'mcp-call-' + modelCalls, type: 'function', function: { name: 'mcp_fixture_echo', arguments: '{"key":"fixture-key"}' } };
    const message = receipt ? { content: 'Installed MCP reply' } : { tool_calls: [tool] };
    const reason = receipt ? 'stop' : 'tool_calls';
    if (input.stream) {
      const delta = receipt ? message : { tool_calls: [{ index: 0, ...tool }] };
      response.setHeader('Content-Type', 'text/event-stream');
      response.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: reason }] }) + '\n\ndata: [DONE]\n\n');
    } else {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message }, finish_reason: reason }] }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = 'http://127.0.0.1:' + address.port, services = join(directory, 'services.json');
  const proxy = createServer((request, response) => {
    const target = new URL(request.url!);
    assert.equal(target.origin, origin);
    assert.ok(['/sse', '/messages'].includes(target.pathname));
    proxyRequests++;
    const upstream = requestHttp(target, { method: request.method, headers: request.headers }, incoming => {
      response.writeHead(incoming.statusCode!, incoming.headers);
      incoming.pipe(response);
    });
    upstream.on('error', () => response.destroy());
    response.on('close', () => upstream.destroy());
    request.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const proxyAddress = proxy.address();
  assert.ok(proxyAddress && typeof proxyAddress === 'object');
  await writeFile(services, JSON.stringify({ providers: [{ providerBase: origin + '/v1', apiKey: 'SYNTHETIC_MCP_PROVIDER' }], httpOrigins: [], mcp: { fixture: origin + mcpPath }, ...(oauth ? { mcpOAuth: { fixture: { issuer: origin, scope: 'fixture:read' } } } : {}), ...(legacy ? { mcpProxy: 'http://127.0.0.1:' + proxyAddress.port } : {}) }), { mode: 0o600 });
  let gateway: ReturnType<typeof launch> | undefined;
  let peer: WebSocket | undefined;
  try {
    await command(join(checkout, '.venv/bin/python'), [join(checkout, 'scripts/install_ts_gateway_pilot.py'), '--destination', installation, '--node', process.execPath]);
    const entry = join(installation, 'nanobot'), profile = join(directory, 'pilot/pilot.json');
    await command(join(installation, 'python-env/bin/python'), ['-IB', '-m', 'nanobot.cli.typescript_pilot_profile', '--source-config', source.configRoot, '--source-state', source.stateRoot, '--source-workspace', source.workspaceRoot, '--destination', join(directory, 'pilot'), '--services', services, '--model', 'installed-mcp-model', '--provenance', 'synthetic-fixture', '--source-stopped'], { HOME: directory, PATH: '', LANG: 'C.UTF-8' });
    const config = JSON.parse(await readFile(join(directory, 'pilot/config/config.json'), 'utf8'));
    const secret = config.channels.websocket.tokenIssueSecret;
    const tape: ConfigObject[] = [];
    const until = async <T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> => {
      for (let attempt = 0; attempt < 240; attempt++) {
        const value = await read();
        if (value !== undefined) return value;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.fail('The installed MCP fixture did not settle. ' + JSON.stringify({ events: tape.slice(-10).map(({ event, request_id, turn_id, error, detail, outcome }) => ({ event, request_id, turn_id, error, detail, outcome })), initializations, modelCalls, invocations }) + gateway?.diagnostics());
    };
    async function connect() {
      gateway = launch(entry, profile, directory);
      const ready = await gateway.ready, url = String(ready.url);
      const auth = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + secret } })).json();
      assert.ok(auth.terminal.webui.capabilities.includes('webui.mcp.execution.v1'));
      const socket = peer = new WebSocket(url.replace('http:', 'ws:') + '/ws?token=' + auth.token);
      socket.on('message', bytes => tape.push(JSON.parse(bytes.toString())));
      await once(socket, 'open');
      return { url, socket, headers: { Authorization: 'Bearer ' + auth.api_token } };
    }
    let gatewayClient = await connect(), serial = 0;
    const mutate = async (action: string, payload: ConfigObject) => {
      const id = 'mcp-fixture-' + ++serial;
      gatewayClient.socket.send(JSON.stringify({ type: 'webui_request', request_id: id, action: 'settings.mcp.' + action, payload }));
      return until(() => tape.find(row => row.request_id === id));
    };
    const row = async (name: string) => {
      const payload = await (await fetch(gatewayClient.url + '/api/settings/mcp-presets', { headers: gatewayClient.headers })).json();
      return payload.presets.find((value: ConfigObject) => value.name === name);
    };
    const save = { name: 'fixture', transport: legacy ? 'sse' : 'streamableHttp', url: origin + mcpPath, enabled_tools: ['echo'], use_proxy: legacy, ...(oauth ? { auth: 'oauth' } : {}) };
    assert.equal((await mutate('custom', { ...save, url: origin + '/denied' })).ok, false);
    assert.equal((await mutate('custom', save)).ok, true);
    for (const enabledTools of ['echo', ['echo', false], null]) {
      const bad = await mutate('import', { config: { mcpServers: { fixture: { type: save.transport, url: save.url, enabledTools } } } });
      assert.equal((bad.error as ConfigObject).status, 400);
    }
    if (oauth) {
      assert.equal((await mutate('oauth_start', { name: 'missing' })).ok, false);
      const begin = await mutate('oauth_start', { name: 'fixture' });
      assert.equal(begin.ok, true, JSON.stringify(begin));
      const abandoned = begin.result as ConfigObject;
      assert.equal((await mutate('oauth_cancel', { flow_id: abandoned.flow_id })).ok, true);
      const start = await mutate('oauth_start', { name: 'fixture' });
      assert.equal(start.ok, true, JSON.stringify(start));
      const flow = start.result as ConfigObject;
      assert.equal(flow.status, 'authorization_required');
      const statusUrl = gatewayClient.url + '/api/settings/mcp-oauth/status?flow_id=' + flow.flow_id;
      assert.equal((await fetch(statusUrl)).status, 401);
      assert.equal((await (await fetch(statusUrl, { headers: gatewayClient.headers })).json()).status, 'authorization_required');
      const authorization = await fetch(String(flow.authorization_url), { redirect: 'manual' });
      const callback = authorization.headers.get('location')!;
      const altered = new URL(callback);
      altered.port = String(address.port);
      assert.equal((await mutate('oauth_complete', { flow_id: flow.flow_id, callback_url: altered.href })).ok, false);
      assert.equal(exchanges, 0);
      assert.equal((await fetch(callback, { redirect: 'manual' })).status, 200);
      assert.equal((await (await fetch(statusUrl, { headers: gatewayClient.headers })).json()).status, 'connected');
      assert.equal((await mutate('oauth_complete', { flow_id: flow.flow_id, callback_url: callback })).ok, false);
      assert.equal(exchanges, 1);
      assert.equal(registrations, 2);
      const credentials = join(directory, 'pilot/config/auth/mcp.json');
      assert.equal((await stat(credentials)).mode & 0o777, 0o600);
      assert.equal(JSON.parse(await readFile(credentials, 'utf8')).servers.fixture.tokens.access_token, 'fixture-mcp-access');
      const { GatewayMcpOAuth } = await import('../src/gateway/mcp-oauth.ts');
      const probe = new GatewayMcpOAuth(join(directory, 'pilot/config'), async () => {});
      try {
        for (const grant of [{ issuer: origin, scope: 'fixture:other' }, { issuer: origin, scope: 'fixture:read', clientId: 'other' }]) {
          await assert.rejects(probe.authorization('fixture', origin + mcpPath, grant), /authorization is required/u);
        }
        assert.equal(refreshes, 0);
      } finally { await probe.close(); }
    }
    await until(async () => (await row('fixture'))?.runtime_status === 'connected' ? true : undefined);
    const tested = await mutate('test', { name: 'fixture' });
    assert.equal(tested.ok, true);
    assert.deepEqual((tested.result as { last_action: { tool_names: string[] } }).last_action.tool_names, ['mcp_fixture_echo', 'mcp_fixture_excluded']);
    const prior = initializations;
    assert.equal((await mutate('reconnect', { name: 'fixture' })).ok, true);
    await until(async () => initializations > prior && (await row('fixture'))?.runtime_status === 'connected' ? true : undefined);
    gatewayClient.socket.send(JSON.stringify({ type: 'message', chat_id: 'fixture', turn_id: 'bad-mcp', content: 'Refused selection', mcp_presets: [{ name: 'missing' }], webui: true }));
    assert.match(String((await until(() => tape.find(item => item.turn_id === 'bad-mcp' && item.event === 'error'))).detail), /outside the selected profile grant/);
    assert.equal(modelCalls, 0);
    async function turn(id: string) {
      gatewayClient.socket.send(JSON.stringify({ type: 'message', chat_id: 'fixture', turn_id: id, content: 'Use the fixture MCP tool', mcp_presets: [{ name: 'fixture' }], webui: true }));
      assert.equal((await until(() => tape.find(item => item.turn_id === id && item.event === 'turn_end'))).outcome, 'completed');
    }
    await turn('mcp-first');
    const thread = await (await fetch(gatewayClient.url + '/api/sessions/' + encodeURIComponent('websocket:fixture') + '/webui-thread', { headers: gatewayClient.headers })).json();
    assert.deepEqual(thread.events.find((row: ConfigObject) => row.turn_id === 'mcp-first' && row.event === 'user_message').mcp_presets, [{ name: 'fixture' }]);
    assert.equal(invocations, 1);
    gatewayClient.socket.close();
    await stop(gateway!.child);
    if (oauth && !refreshes) await new Promise(resolve => setTimeout(resolve, 4200));
    gatewayClient = await connect();
    await until(async () => (await row('fixture'))?.runtime_status === 'connected' ? true : undefined);
    await turn('mcp-after-restart');
    assert.equal(invocations, 2);
    if (oauth) {
      gatewayClient.socket.send(JSON.stringify({ type: 'new_chat', request_id: 'mcp-client-draft' }));
      const chat = String((await until(() => tape.find(frame => frame.event === 'attached' && frame.request_id === 'mcp-client-draft'))).chat_id);
      const installed = JSON.parse(await readFile(join(installation, 'installation.json'), 'utf8'));
      const tui = driver(join(checkout, '.venv/bin/python'), fileURLToPath(new URL('./gateway-public-tui.py', import.meta.url)), {
        executable: join(installation, 'nanobot-tui'), root: join(directory, 'mcp-tui'), url: gatewayClient.url, secret, version: installed.version,
        chat, workspace: join(directory, 'pilot/workspace'), mention: 'fixture', expected: 'Installed MCP reply',
      });
      try {
        assert.equal((await tui.next()).stage, 'tui-ready');
        await tui.done();
      } finally { if (tui.child.exitCode === null) tui.child.kill('SIGTERM'); }
      const persisted = await (await fetch(gatewayClient.url + '/api/sessions/' + encodeURIComponent('websocket:' + chat) + '/webui-thread', { headers: gatewayClient.headers })).json();
      assert.deepEqual(persisted.events.find((event: ConfigObject) => event.event === 'user_message').mcp_presets, [{ name: 'fixture' }]);
      assert.equal(invocations, 3);
    }
    if (legacy) {
      for (const stream of streams.values()) stream.end();
      await until(async () => (await row('fixture'))?.runtime_status === 'failed' ? true : undefined);
      assert.deepEqual((await row('fixture'))?.tool_names, []);
      gatewayClient.socket.send(JSON.stringify({ type: 'message', chat_id: 'fixture', turn_id: 'closed-mcp', content: 'Refused closed MCP', mcp_presets: [{ name: 'fixture' }], webui: true }));
      assert.match(String((await until(() => tape.find(item => item.turn_id === 'closed-mcp' && item.event === 'error'))).detail), /not connected/u);
    }
    assert.equal((await mutate('remove', { name: 'fixture' })).ok, true);
    assert.equal(await row('fixture'), undefined);
    assert.equal(deniedRequests, 0);
    if (oauth) {
      assert.equal(refreshes, 1);
      assert.equal(exchanges, 1);
      const store = JSON.parse(await readFile(join(directory, 'pilot/config/auth/mcp.json'), 'utf8'));
      assert.equal(store.servers.fixture, undefined);
    }
    await until(() => deletions >= 4 ? true : undefined);
    if (legacy) {
      assert.ok(messageRequests >= 14);
      assert.equal(proxyRequests, streamSequence + messageRequests);
    }
  } finally {
    peer?.close();
    if (gateway) await stop(gateway.child);
    proxy.closeAllConnections();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
  t.diagnostic('Selected CLI, authorized real MCP discovery and invocation, persisted tool scope and mention, restart, endpoint refusal, live test and reconnect, remote session cleanup');
});

test('installed stdio MCP and Agent Plugins execute inside the selected workspace sandbox', { timeout: 180000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-installed-extensions-'));
  const installation = join(directory, 'installation'), scope = join(directory, 'pilot');
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') };
  for (const path of Object.values(source)) await mkdir(path, { mode: 0o700 });
  const privateFile = join(source.configRoot, 'private-fixture');
  await writeFile(privateFile, 'must not be readable in the sandbox');
  await writeFile(join(source.configRoot, 'config.json'), JSON.stringify({ agents: { defaults: { workspace: source.workspaceRoot } } }));
  let modelCalls = 0, release!: () => void, holdReached!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { holdReached = resolve; });
  const provider = createServer(async (request, response) => {
    assert.equal(request.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    const names = ((input.tools ?? []) as { function: { name: string } }[]).map(row => row.function.name).filter(name => name.startsWith('mcp_'));
    const last = input.messages.at(-1), rendered = JSON.stringify(last), finished = last.role === 'tool';
    const plugin = JSON.stringify(input.messages[0]).includes('SYNTHETIC_EXTENSION_SKILL');
    const resource = rendered.includes('read fixture'), prompt = rendered.includes('fill fixture');
    modelCalls++;
    if (!finished && rendered.includes('without profile extensions')) {
      assert.deepEqual(names, []);
      assert.equal(plugin, false);
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Restricted workspace receipt' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
      return;
    }
    if (!finished && rendered.includes('hold owner receipt')) { holdReached(); await hold; }
    if (!finished && resource) assert.deepEqual(names, ['mcp_local_resource_note']);
    if (!finished && prompt) assert.deepEqual(names, ['mcp_local_prompt_reply']);
    if (finished) assert.match(String(last.content), /Local (?:stdio tool|resource|prompt) receipt/);
    if (!finished && /extension sample/.test(rendered)) assert.equal(plugin, true);
    if (!finished && /only echo/.test(rendered)) assert.deepEqual(names, ['mcp_local_echo']);
    const prefix = plugin && (rendered.includes('extension sample') || last.role === 'tool') && names.some(name => name.startsWith('mcp_synthetic-extension_'))
      ? 'mcp_synthetic-extension_' : 'mcp_local_';
    const name = prefix + (resource ? 'resource_note' : prompt ? 'prompt_reply' : 'echo');
    if (!finished) assert.ok(names.includes(name), JSON.stringify(names));
    const tool = { id: 'extension-call-' + modelCalls, type: 'function', function: { name, arguments: prompt ? '{"word":"fixture"}' : '{}' } };
    const delta = finished ? { content: 'Installed extension reply' } : { tool_calls: [{ index: 0, ...tool }] };
    response.setHeader('Content-Type', 'text/event-stream');
    response.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finished ? 'stop' : 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert.ok(address && typeof address === 'object');
  const services = join(directory, 'services.json'), workspace = join(scope, 'workspace'), args = ['-IB', './local-mcp.py', privateFile];
  await writeFile(services, JSON.stringify({
    providers: [{ providerBase: 'http://127.0.0.1:' + address.port + '/v1', apiKey: 'SYNTHETIC_EXTENSION_PROVIDER' }], httpOrigins: [],
    mcp: { local: { command: '/usr/bin/python3', args } }, agentPlugins: ['synthetic-extension'],
  }), { mode: 0o600 });
  let gateway: ReturnType<typeof launch> | undefined;
  let socket: WebSocket | undefined;
  try {
    await command(join(checkout, '.venv/bin/python'), [join(checkout, 'scripts/install_ts_gateway_pilot.py'), '--destination', installation, '--node', process.execPath]);
    const entry = join(installation, 'nanobot'), profile = join(scope, 'pilot.json');
    await command(join(installation, 'python-env/bin/python'), ['-IB', '-m', 'nanobot.cli.typescript_pilot_profile', '--source-config', source.configRoot, '--source-state', source.stateRoot, '--source-workspace', source.workspaceRoot, '--destination', scope, '--services', services, '--model', 'installed-extension-model', '--provenance', 'synthetic-fixture', '--source-stopped'], { HOME: directory, PATH: '', LANG: 'C.UTF-8' });
    const config = JSON.parse(await readFile(join(scope, 'config/config.json'), 'utf8'));
    const script = await readFile(new URL('./mcp-extension-fixture.py', import.meta.url));
    await writeFile(join(workspace, 'local-mcp.py'), script);
    const packageRoot = join(workspace, 'plugins/synthetic-extension');
    await mkdir(join(packageRoot, 'skills/synthetic-extension-skill'), { recursive: true });
    await writeFile(join(packageRoot, 'server.py'), script);
    await writeFile(join(packageRoot, 'plugin.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'synthetic-extension',
      extensions: { 'dev.nanobot': { displayName: 'Synthetic Extension' } },
    }));
    await writeFile(join(packageRoot, 'mcp.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      mcpServers: { local: { type: 'stdio', command: 'python3', args: ['-IB', './server.py', privateFile] } },
    }));
    await writeFile(join(packageRoot, 'skills/synthetic-extension-skill/SKILL.md'), '---\nname: synthetic-extension-skill\nalways: true\ndescription: SYNTHETIC_EXTENSION_SKILL\n---\nSYNTHETIC_EXTENSION_SKILL\n');
    gateway = launch(entry, profile, directory);
    const ready = await gateway.ready, url = String(ready.url);
    const auth = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + config.channels.websocket.tokenIssueSecret } })).json();
    assert.ok(auth.terminal.webui.capabilities.includes('webui.plugins.execution.v1'));
    const headers = { Authorization: 'Bearer ' + auth.api_token }, frames: ConfigObject[] = [];
    const peer = socket = new WebSocket(url.replace('http:', 'ws:') + '/ws?token=' + auth.token);
    peer.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
    await once(peer, 'open');
    async function until<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
      for (let attempt = 0; attempt < 240; attempt++) {
        const value = await read();
        if (value !== undefined) return value;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.fail('The local extension exchange did not settle. ' + JSON.stringify(frames.slice(-10).map(({ event, request_id, turn_id, error, detail }) => ({ event, request_id, turn_id, error, detail }))) + gateway?.diagnostics());
    }
    let serial = 0;
    async function mutate(action: string, payload: ConfigObject) {
      const id = 'extension-fixture-' + ++serial;
      peer.send(JSON.stringify({ type: 'webui_request', request_id: id, action: 'settings.mcp.' + action, payload }));
      return until(() => frames.find(row => row.request_id === id));
    }
    async function row(name: string): Promise<ConfigObject | undefined> {
      const payload = await (await fetch(url + '/api/settings/mcp-presets', { headers })).json();
      return payload.presets.find((item: ConfigObject) => item.name === name);
    }
    async function connected(name: string) { await until(async () => (await row(name))?.runtime_status === 'connected' ? true : undefined); }
    async function turn(id: string, content: string, name: string) {
      peer.send(JSON.stringify({ type: 'message', chat_id: id, turn_id: id, content, mcp_presets: [{ name }], webui: true }));
      assert.equal((await until(() => frames.find(item => item.turn_id === id && item.event === 'turn_end'))).outcome, 'completed');
    }
    const save = { name: 'local', transport: 'stdio', command: '/usr/bin/python3', args };
    assert.equal((await mutate('custom', { ...save, args: [...args, 'not granted'] })).ok, false);
    assert.equal((await mutate('custom', save)).ok, true);
    await connected('local');
    assert.equal((await mutate('tools', { name: 'local', enabled_tools: ['mcp_local_resource_note'] })).ok, true);
    await turn('stdio-resource', 'read fixture', 'local');
    assert.equal((await mutate('tools', { name: 'local', enabled_tools: ['mcp_local_prompt_reply'] })).ok, true);
    await turn('stdio-prompt', 'fill fixture', 'local');
    assert.equal((await mutate('tools', { name: 'local', enabled_tools: ['echo'] })).ok, true);
    await turn('stdio-echo', 'only echo', 'local');

    const plugin = 'plugin-synthetic-extension';
    assert.equal((await row(plugin))?.enabled, false);
    assert.equal((await mutate('enable', { name: 'plugin-ungranted' })).ok, false);
    const enabled = await mutate('enable', { name: plugin });
    assert.equal(enabled.ok, true, JSON.stringify(enabled.error));
    await connected(plugin);
    await turn('plugin-echo', 'extension sample', plugin);
    const readSkills = async () => {
      const response = await fetch(url + '/api/webui/skills', { headers });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.match(JSON.stringify(await readSkills()), /synthetic-extension-skill/);
    const workspaceId = createHash('sha256').update(workspace).digest('hex').slice(0, 12);
    assert.equal(await readFile(join(scope, 'config/plugin-data', workspaceId, 'synthetic-extension/startup'), 'utf8'), 'isolated plugin');
    const project = join(workspace, 'restricted');
    await mkdir(project);
    const workspace_scope = { project_path: project, access_mode: 'restricted' };
    peer.send(JSON.stringify({ type: 'message', chat_id: 'child-project', turn_id: 'refuse-project-extension', content: 'Outside the extension project', mcp_presets: [{ name: plugin }], workspace_scope, webui: true }));
    assert.match(String((await until(() => frames.find(item => item.turn_id === 'refuse-project-extension' && item.event === 'error'))).detail), /require the selected profile workspace/u);
    peer.send(JSON.stringify({ type: 'message', chat_id: 'child-project', turn_id: 'ordinary-project', content: 'Reply without profile extensions', workspace_scope, webui: true }));
    assert.equal((await until(() => frames.find(item => item.turn_id === 'ordinary-project' && item.event === 'turn_end'))).outcome, 'completed');

    peer.send(JSON.stringify({ type: 'message', chat_id: 'queued-extensions', turn_id: 'first-owner', content: 'hold owner receipt', mcp_presets: [{ name: 'local' }], webui: true }));
    await reached;
    peer.send(JSON.stringify({ type: 'message', chat_id: 'queued-extensions', turn_id: 'next-owner', content: 'extension sample separate turn', mcp_presets: [{ name: plugin }], webui: true }));
    try {
      await until(() => frames.find(item => item.turn_id === 'next-owner' && item.event === 'message_accepted'));
    } finally { release(); }
    for (const id of ['first-owner', 'next-owner']) assert.equal((await until(() => frames.find(item => item.turn_id === id && item.event === 'turn_end'))).outcome, 'completed');

    await writeFile(join(packageRoot, 'oversized-fixture'), Buffer.alloc(8 * 1024 * 1024));
    await turn('stdio-after-invalid', 'only echo', 'local');
    const modified = await row(plugin);
    assert.equal(modified?.enabled, false);
    assert.equal(modified?.runtime_status, undefined);
    assert.doesNotMatch(JSON.stringify(await readSkills()), /synthetic-extension-skill/);
    assert.equal((await mutate('disable', { name: plugin })).ok, true);
    await writeFile(join(workspace, 'stop-fixture'), '');
    await until(async () => (await row('local'))?.runtime_status === 'failed' ? true : undefined);
    const calls = modelCalls;
    peer.send(JSON.stringify({ type: 'message', chat_id: 'closed-local', turn_id: 'refuse-closed-local', content: 'MCP process has exited', mcp_presets: [{ name: 'local' }], webui: true }));
    assert.match(String((await until(() => frames.find(item => item.turn_id === 'refuse-closed-local' && item.event === 'error'))).detail), /not connected/u);
    assert.equal(modelCalls, calls);
    assert.equal(modelCalls, 15);
  } finally {
    release();
    socket?.close();
    if (gateway) await stop(gateway.child);
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
  t.diagnostic('Real sandboxed stdio tools, resources and prompts, live filtered commands, fingerprint-gated plugin MCP and skill, and refusal of an ungranted command vector');
});

test('installed CLI app settings manage an offline npm extension and execute the updated entry point', { timeout: 220000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-installed-cli-app-')), installation = join(directory, 'installation'), scope = join(directory, 'pilot');
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') };
  for (const path of Object.values(source)) await mkdir(path, { mode: 0o700 });
  await writeFile(join(source.configRoot, 'config.json'), JSON.stringify({ agents: { defaults: { workspace: source.workspaceRoot } } }));
  const privateFile = join(source.configRoot, 'private-fixture');
  await writeFile(privateFile, 'private fixture outside CLI sandbox');
  let calls = 0;
  const provider = createServer(async (request, response) => {
    assert.equal(request.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    const selected = (input.tools as { function: { name: string; parameters: { properties: { name: { enum: string[] } } } } }[]).find(row => row.function.name === 'run_cli_app');
    assert.deepEqual(selected?.function.parameters.properties.name.enum, ['local-kit']);
    const last = input.messages.at(-1), finished = last.role === 'tool';
    const ordinary = JSON.stringify(input.messages).includes('Verify normal result');
    if (finished) assert.match(String(last.content), ordinary ? /CLI fixture v2 mode normal/ : /CLI app local-kit exited 3.+synthetic failure/s);
    else assert.match(JSON.stringify(last.content), /Selected CLI apps: local-kit/);
    const tool = { id: 'cli-fixture-' + ++calls, type: 'function', function: { name: 'run_cli_app', arguments: JSON.stringify({
      name: 'local-kit', args: [ordinary ? 'normal' : 'error', privateFile],
    }) } };
    const delta = finished ? { content: 'Installed CLI reply' } : { tool_calls: [{ index: 0, ...tool }] };
    response.setHeader('Content-Type', 'text/event-stream');
    response.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finished ? 'stop' : 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert.ok(address && typeof address === 'object');
  const services = join(directory, 'services.json'), workspace = join(scope, 'workspace');
  await writeFile(services, JSON.stringify({
    providers: [{ providerBase: 'http://127.0.0.1:' + address.port + '/v1', apiKey: 'SYNTHETIC_CLI_PROVIDER' }], httpOrigins: [],
    cliApps: { 'local-kit': { entryPoint: 'fixture-cli', strategy: 'npm', displayName: 'Local Kit Fixture', manager: 'node',
      managerArgs: ['./vendor/npm/bin/npm-cli.js'], packageFile: './kit-one.tgz', updateFile: './kit-two.tgz' } },
  }), { mode: 0o600 });
  let gateway: ReturnType<typeof launch> | undefined;
  let socket: WebSocket | undefined;
  try {
    await command(join(checkout, '.venv/bin/python'), [join(checkout, 'scripts/install_ts_gateway_pilot.py'), '--destination', installation, '--node', process.execPath]);
    const entry = join(installation, 'nanobot'), profile = join(scope, 'pilot.json');
    await command(join(installation, 'python-env/bin/python'), ['-IB', '-m', 'nanobot.cli.typescript_pilot_profile', '--source-config', source.configRoot, '--source-state', source.stateRoot, '--source-workspace', source.workspaceRoot, '--destination', scope, '--services', services, '--model', 'installed-cli-model', '--provenance', 'synthetic-fixture', '--source-stopped'], { HOME: directory, PATH: '', LANG: 'C.UTF-8' });
    const config = JSON.parse(await readFile(join(scope, 'config/config.json'), 'utf8'));
    await mkdir(join(workspace, 'vendor'));
    await cp(join(dirname(process.execPath), '../lib/node_modules/npm'), join(workspace, 'vendor/npm'), { recursive: true, verbatimSymlinks: true });
    const staging = join(directory, 'package');
    await mkdir(staging);
    for (const [version, file] of [[1, 'kit-one.tgz'], [2, 'kit-two.tgz']] as const) {
      await writeFile(join(staging, 'package.json'), JSON.stringify({ name: 'local-kit-fixture', version: version + '.0.0', bin: { 'fixture-cli': 'cli.cjs' } }));
      const script = [
        '#!/usr/bin/env node',
        "const {existsSync} = require('node:fs');",
        "const mode = process.argv[2];",
        "if (existsSync(process.argv[3] || '/unavailable')) { process.exitCode = 4; }",
        "else if (mode === 'error') { console.error('synthetic failure'); process.exitCode = 3; }",
        "else console.log('CLI fixture v" + version + " mode ' + mode);",
      ].join('\n') + '\n';
      await writeFile(join(staging, 'cli.cjs'), script, { mode: 0o755 });
      await command('/usr/bin/tar', ['-czf', join(workspace, file), '-C', directory, 'package']);
    }
    gateway = launch(entry, profile, directory);
    const ready = await gateway.ready, url = String(ready.url), secret = config.channels.websocket.tokenIssueSecret;
    const preflight = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + secret } })).json();
    assert.ok(preflight.terminal.webui.capabilities.includes('webui.cli-apps.execution.v1'), JSON.stringify(preflight.terminal.webui));
    const catalog = await fetch(url + '/api/settings/cli-apps', { headers: { Authorization: 'Bearer ' + preflight.api_token } });
    const catalogPayload = await catalog.json();
    assert.equal(catalog.status, 200, JSON.stringify(catalogPayload));
    assert.ok(catalogPayload.apps.some((item: ConfigObject) => item.name === 'local-kit' && item.install_supported === true));

    const browser = browserDriver({ url, secret, browserRoot: join(directory, 'cli-browser'), cliSettings: { name: 'local-kit', display: 'Local Kit Fixture' } });
    try {
      assert.deepEqual(await browser.next(), { cliInstalled: true, cliTested: true, cliUpdated: true });
      await browser.done();
    } finally { if (browser.child.exitCode === null) browser.child.kill('SIGTERM'); }
    const auth = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + secret } })).json();
    assert.ok(auth.terminal.webui.capabilities.includes('webui.cli-apps.execution.v1'));
    const headers = { Authorization: 'Bearer ' + auth.api_token }, frames: ConfigObject[] = [];
    const peer = socket = new WebSocket(url.replace('http:', 'ws:') + '/ws?token=' + auth.token);
    peer.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
    await once(peer, 'open');
    async function until<T>(read: () => T | undefined): Promise<T> {
      for (let attempt = 0; attempt < 240; attempt++) {
        const found = read(); if (found !== undefined) return found;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.fail('The local CLI app exchange did not settle. ' + JSON.stringify(frames.slice(-10).map(({ event, error, detail, request_id, turn_id }) => ({ event, error, detail, request_id, turn_id }))));
    }
    for (const [id, text] of [['cli-normal', 'Verify normal result'], ['cli-error', 'Verify failure result']]) {
      peer.send(JSON.stringify({ type: 'message', chat_id: id, turn_id: id, content: text, cli_apps: [{ name: 'local-kit' }], webui: true }));
      assert.equal((await until(() => frames.find(row => row.event === 'turn_end' && row.turn_id === id))).outcome, 'completed');
    }
    const thread = await (await fetch(url + '/api/sessions/' + encodeURIComponent('websocket:cli-normal') + '/webui-thread', { headers })).json();
    assert.equal(thread.events.find((row: ConfigObject) => row.event === 'user_message').cli_apps[0].name, 'local-kit');
    peer.send(JSON.stringify({ type: 'webui_request', request_id: 'not-granted', action: 'settings.cli_app.install', payload: { name: 'wrong' } }));
    assert.equal(((await until(() => frames.find(row => row.request_id === 'not-granted'))).error as ConfigObject).status, 403);
    peer.send(JSON.stringify({ type: 'webui_request', request_id: 'cli-remove', action: 'settings.cli_app.uninstall', payload: { name: 'local-kit' } }));
    assert.equal((await until(() => frames.find(row => row.request_id === 'cli-remove'))).ok, true);
    const after = await (await fetch(url + '/api/settings/cli-apps?installed_only=1', { headers })).json();
    assert.equal(after.installed_count, 0);
    assert.equal(calls, 4);
  } finally {
    socket?.close();
    if (gateway) await stop(gateway.child);
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
  t.diagnostic('Production Chromium installed, tested and updated a local npm package, the selected gateway executed the updated CLI from model calls including a nonzero result, and authenticated removal cleared the receipts');
});

test('installed CLI supports local wheel strategies and preserves optional feature CLI ownership', { timeout: 220000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-installed-cli-strategies-')), installation = join(directory, 'installation');
  const scope = join(directory, 'pilot'), workspace = join(scope, 'workspace'), vendor = join(workspace, 'vendor');
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') };
  const sourceConfig = join(source.configRoot, 'config.json'), pilotConfig = join(scope, 'config/config.json');
  const wheel = 'fixture_cli-1.0-py3-none-any.whl';
  const environment = { HOME: directory, PATH: '', LANG: 'C.UTF-8', NO_COLOR: '1', PIP_NO_INDEX: '1', UV_OFFLINE: '1' };
  for (const path of Object.values(source)) await mkdir(path, { mode: 0o700 });
  await writeFile(sourceConfig, JSON.stringify({ agents: { defaults: { workspace: source.workspaceRoot } } }));
  let calls = 0;
  const provider = createServer(async (request, response) => {
    assert.equal(request.url, '/v1/chat/completions');
    let raw = '';
    for await (const part of request) raw += part;
    const input = JSON.parse(raw);
    const last = input.messages.at(-1), done = last.role === 'tool';
    const toolSchema = input.tools.find((row: ConfigObject) => (row.function as ConfigObject).name === 'run_cli_app');
    const [name] = toolSchema.function.parameters.properties.name.enum;
    assert.ok(['local-pip', 'local-uv', 'local-bundled', 'local-brew'].includes(name));
    const fixtureReceipt = /local-(?:pip|uv)/u.test(name) ? 'wheel receipt' : name === 'local-bundled' ? 'bundled receipt' : 'formula receipt';
    if (done) assert.match(String(last.content), new RegExp(fixtureReceipt));
    const tool = { id: 'package-strategy-' + ++calls, type: 'function', function: { name: 'run_cli_app', arguments: JSON.stringify({ name, args: ['fixture'] }) } };
    const delta = done ? { content: 'Installed strategy reply' } : { tool_calls: [{ index: 0, ...tool }] };
    response.setHeader('Content-Type', 'text/event-stream');
    response.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: done ? 'stop' : 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert.ok(address && typeof address === 'object');
  const services = join(directory, 'services.json');
  await writeFile(services, JSON.stringify({
    providers: [{ providerBase: 'http://127.0.0.1:' + address.port + '/v1', apiKey: 'SYNTHETIC_STRATEGY_PROVIDER' }], httpOrigins: [],
    cliApps: {
      'local-pip': { entryPoint: 'fixture-wheel', strategy: 'pip', manager: './vendor/python-with-pip', packageFile: './vendor/' + wheel },
      'local-uv': { entryPoint: 'fixture-wheel', strategy: 'uv', manager: './vendor/uv', packageFile: './vendor/' + wheel },
      'local-bundled': { entryPoint: './vendor/bundled-fixture' },
      'local-brew': { entryPoint: 'fixture-formula', strategy: 'brew', manager: './vendor/brew-contract', packageFile: './vendor/fixture.rb' },
    },
  }), { mode: 0o600 });
  let gateway: ReturnType<typeof launch> | undefined;
  let peer: WebSocket | undefined;
  try {
    const fixturePython = join(checkout, '.venv/bin/python');
    await command(fixturePython, [join(checkout, 'scripts/install_ts_gateway_pilot.py'), '--destination', installation, '--node', process.execPath]);
    const entry = join(installation, 'nanobot'), python = join(installation, 'python-env/bin/python'), profile = join(scope, 'pilot.json');
    await command(python, ['-IB', '-c', 'import aiohttp'], environment);
    assert.match(await command(entry, ['plugins', 'list', '--config', sourceConfig], environment), /napcat/iu);
    assert.match(await command(entry, ['plugins', 'enable', 'napcat', '--config', sourceConfig], environment), /Enabled channel 'napcat'/u);
    assert.equal(JSON.parse(await readFile(sourceConfig, 'utf8')).channels.napcat.enabled, true);
    assert.match(await command(entry, ['plugins', 'disable', 'napcat', '--config', sourceConfig], environment), /Disabled channel 'napcat'/u);
    assert.equal(JSON.parse(await readFile(sourceConfig, 'utf8')).channels.napcat.enabled, false);
    await command(python, ['-IB', '-m', 'nanobot.cli.typescript_pilot_profile', '--source-config', source.configRoot, '--source-state', source.stateRoot, '--source-workspace', source.workspaceRoot, '--destination', scope, '--services', services, '--model', 'installed-package-model', '--provenance', 'synthetic-fixture', '--source-stopped'], environment);
    const original = await readFile(pilotConfig);
    assert.match(await command(entry, ['plugins', 'list', '--config', pilotConfig], environment), /napcat/iu);
    for (const operation of ['enable', 'disable']) {
      const child = spawn(entry, ['plugins', operation, 'napcat', '--config', pilotConfig], { cwd: directory, env: environment });
      let output = '';
      child.stdout.on('data', bytes => { output += bytes; });
      child.stderr.on('data', bytes => { output += bytes; });
      assert.equal((await once(child, 'close'))[0], 1, output);
      assert.match(output, /owned by the TypeScript pilot/u);
    }
    assert.deepEqual(await readFile(pilotConfig), original);
    await mkdir(vendor);
    const pip = (await command(fixturePython, ['-IB', '-c', "import ensurepip,pathlib;print(next(pathlib.Path(ensurepip.__file__).with_name('_bundled').glob('pip-*.whl')))"])).trim();
    const uv = (await command('/usr/bin/which', ['uv'])).trim();
    await cp(pip, join(vendor, 'pip.whl'));
    await cp(uv, join(vendor, 'uv'), { dereference: true });
    await writeFile(join(vendor, 'python-with-pip'), '#!/bin/sh\nPYTHONPATH="./vendor/pip.whl" exec /usr/bin/python3 "$@"\n', { mode: 0o755 });
    await writeFile(join(vendor, 'bundled-fixture'), '#!/bin/sh\nprintf "bundled receipt %s\\n" "$1"\n', { mode: 0o755 });
    await writeFile(join(vendor, 'fixture.rb'), 'Synthetic local formula contract\n');
    await writeFile(join(vendor, 'brew-contract'), [
      '#!/bin/sh', 'set -eu', '[ "$1" = install ]', '[ "$(cat "$2")" = "Synthetic local formula contract" ]',
      'mkdir -p "$HOMEBREW_PREFIX/bin" "$HOMEBREW_CELLAR"',
      'cat >"$HOMEBREW_PREFIX/bin/fixture-formula" <<\'FORMULA\'',
      '#!/bin/sh', 'printf "formula receipt %s\\n" "$1"', 'FORMULA',
      'chmod +x "$HOMEBREW_PREFIX/bin/fixture-formula"',
    ].join('\n') + '\n', { mode: 0o755 });
    await command(fixturePython, ['-IB', '-c', [
      'import sys, zipfile',
      'root = "fixture_cli-1.0.dist-info/"',
      'files = {"fixture_cli.py": "import sys\\ndef main(): print(\'wheel receipt \' + sys.argv[1])\\n",',
      '         root + "METADATA": "Metadata-Version: 2.1\\nName: fixture-cli\\nVersion: 1.0\\n",',
      '         root + "WHEEL": "Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n",',
      '         root + "entry_points.txt": "[console_scripts]\\nfixture-wheel = fixture_cli:main\\n"}',
      'with zipfile.ZipFile(sys.argv[1], "w") as wheel:',
      '    for name, content in files.items(): wheel.writestr(name, content)',
      '    wheel.writestr(root + "RECORD", "".join(name + ",,\\n" for name in [*files, root + "RECORD"]))',
    ].join('\n'), join(vendor, wheel)]);
    gateway = launch(entry, profile, directory);
    const ready = await gateway.ready, url = String(ready.url), secret = JSON.parse(original.toString()).channels.websocket.tokenIssueSecret;
    const auth = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + secret } })).json();
    assert.ok(auth.terminal.webui.capabilities.includes('webui.cli-apps.execution.v1'));
    assert.equal(auth.terminal.webui.capabilities.includes('webui.user-shell.v1'), false);
    assert.equal(auth.terminal.webui.capabilities.includes('webui.features.execution.v1'), false);
    const headers = { Authorization: 'Bearer ' + auth.api_token }, frames: ConfigObject[] = [];
    const savedFeatures = await (await fetch(url + '/api/settings/nanobot-features', { headers })).json();
    assert.equal(savedFeatures.features.find((row: ConfigObject) => row.name === 'napcat').enabled, false);
    const socket = peer = new WebSocket(url.replace('http:', 'ws:') + '/ws?token=' + auth.token);
    socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
    await once(socket, 'open');
    async function until(isMatch: (frame: ConfigObject) => boolean) {
      for (let attempt = 0; attempt < 360; attempt++) {
        const found = frames.find(isMatch);
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.fail('The installed package strategy exchange did not settle. ' + gateway?.diagnostics());
    }
    const mutation = async (action: string, name: string) => {
      const id = action + ':' + name;
      socket.send(JSON.stringify({ type: 'webui_request', request_id: id, action, payload: { name } }));
      return until(frame => frame.request_id === id);
    };
    assert.equal(((await mutation('settings.feature.enable', 'napcat')).error as ConfigObject).status, 501);
    for (const name of ['local-pip', 'local-uv', 'local-bundled', 'local-brew']) {
      for (const action of ['install', 'test', 'update']) {
        const result = await mutation('settings.cli_app.' + action, name);
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(((result.result as ConfigObject).last_action as ConfigObject).ok, true, JSON.stringify(result));
      }
      if (name === 'local-bundled') {
        socket.send(JSON.stringify({ type: 'new_chat', request_id: 'cli-client-draft' }));
        const chat = String((await until(frame => frame.event === 'attached' && frame.request_id === 'cli-client-draft')).chat_id);
        const installed = JSON.parse(await readFile(join(installation, 'installation.json'), 'utf8'));
        const tui = driver(fixturePython, fileURLToPath(new URL('./gateway-public-tui.py', import.meta.url)), {
          executable: join(installation, 'nanobot-tui'), root: join(directory, 'cli-tui'), url, secret, version: installed.version,
          chat, workspace, mention: name, expected: 'Installed strategy reply',
        });
        try {
          assert.equal((await tui.next()).stage, 'tui-ready');
          await tui.done();
        } finally { if (tui.child.exitCode === null) tui.child.kill('SIGTERM'); }
        const thread = await (await fetch(url + '/api/sessions/' + encodeURIComponent('websocket:' + chat) + '/webui-thread', { headers })).json();
        assert.deepEqual(thread.events.find((event: ConfigObject) => event.event === 'user_message').cli_apps,
          [{ name, display_name: name, entry_point: 'bundled-fixture' }]);
      } else {
        socket.send(JSON.stringify({ type: 'message', chat_id: name, turn_id: name, content: 'Execute the granted package strategy', cli_apps: [{ name }], webui: true }));
        assert.equal((await until(frame => frame.event === 'turn_end' && frame.turn_id === name)).outcome, 'completed');
      }
      const userFile = join(workspace, 'plugins/cli-app-local-brew/author-notes.md');
      if (name === 'local-brew') await writeFile(userFile, 'Keep workspace author notes.');
      const result = await mutation('settings.cli_app.uninstall', name);
      assert.equal(result.ok, true, JSON.stringify(result));
      if (name === 'local-brew') assert.equal(await readFile(userFile, 'utf8'), 'Keep workspace author notes.');
    }
    const remaining = await (await fetch(url + '/api/settings/cli-apps?installed_only=1', { headers })).json();
    assert.equal(remaining.installed_count, 0);
    assert.equal(calls, 8);
  } finally {
    peer?.close();
    if (gateway) await stop(gateway.child);
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
  t.diagnostic('Installed plugins CLI ownership, native offline pip and uv wheels, bundled execution and Homebrew manager boundary through the installed TypeScript gateway');
});

test('installed Python tool entry points require runtime selection and work from the service launch command', { timeout: 220000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'nanobot-python-entrypoint-')), installation = join(folder, 'installation');
  const source = { configRoot: join(folder, 'source-config'), stateRoot: join(folder, 'source-state'), workspaceRoot: join(folder, 'source-workspace') };
  const environment = {
    HOME: folder, PATH: '', LANG: 'C.UTF-8', NO_COLOR: '1', COLUMNS: '1000',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost,::1',
  };
  for (const path of Object.values(source)) await mkdir(path, { mode: 0o700 });
  const configPath = join(source.configRoot, 'config.json'), secret = 'SYNTHETIC_PYTHON_TOOL_BOOTSTRAP';
  const reserve = async () => {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    await new Promise<void>(resolve => server.close(() => resolve()));
    return address.port;
  };
  const healthPort = await reserve(), webPort = await reserve();
  let requests = 0;
  const receipts: string[] = [], errors: unknown[] = [];
  const provider = createServer((request, response) => {
    void (async () => {
      assert.equal(request.url, '/v1/chat/completions');
      let raw = '';
      for await (const part of request) raw += part;
      const input = JSON.parse(raw), last = input.messages.at(-1), done = last.role === 'tool';
      if (!input.tools && JSON.stringify(input.messages).includes('You write short, neutral chat titles.')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content: 'Python entry-point fixture' }, finish_reason: 'stop' }],
        }));
        return;
      }
      requests++;
      assert.ok(input.tools.some((row: { function: { name: string } }) => row.function.name === 'fixture_entrypoint'));
      if (done) receipts.push(String(last.content));
      const tool = { id: 'entrypoint-' + requests, type: 'function', function: { name: 'fixture_entrypoint',
        arguments: JSON.stringify({ mode: String(last.content).includes('fixture failure') ? 'failure' : 'success' }),
      } };
      const reply = done ? { content: 'Python entry-point reply' } : { tool_calls: [tool] };
      const reason = done ? 'stop' : 'tool_calls';
      if (input.stream) {
        const delta = done ? reply : { tool_calls: [{ index: 0, ...tool }] };
        response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: reason }] }) + '\n\ndata: [DONE]\n\n');
      } else {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', ...reply }, finish_reason: reason }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      }
    })().catch(error => { errors.push(error); response.writeHead(500).end(); });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert.ok(address && typeof address === 'object');
  const providerBase = 'http://127.0.0.1:' + address.port + '/v1', services = join(folder, 'services.json');
  await writeFile(services, JSON.stringify({ providers: [{ providerBase, apiKey: 'SYNTHETIC_PLUGIN_PROVIDER' }], httpOrigins: [] }), { mode: 0o600 });
  await writeFile(configPath, JSON.stringify({
    agents: { defaults: { workspace: source.workspaceRoot, provider: 'custom', model: 'python-plugin-fixture', dream: { enabled: false } } },
    providers: { custom: { apiKey: 'SYNTHETIC_PLUGIN_PROVIDER', apiBase: providerBase } },
    gateway: { host: '127.0.0.1', port: healthPort, heartbeat: { enabled: false } },
    channels: { websocket: { enabled: true, host: '127.0.0.1', port: webPort, path: '/ws', tokenIssueSecret: secret, websocketRequiresToken: true } },
  }));
  let child: ChildProcessWithoutNullStreams | undefined, peer: WebSocket | undefined;
  try {
    await command(join(checkout, '.venv/bin/python'), [join(checkout, 'scripts/install_ts_gateway_pilot.py'), '--destination', installation, '--node', process.execPath]);
    const entry = join(installation, 'nanobot'), python = join(installation, 'python-env/bin/python'), profile = join(folder, 'pilot/pilot.json');
    const pilotArgs = ['-IB', '-m', 'nanobot.cli.typescript_pilot_profile', '--source-config', source.configRoot, '--source-state', source.stateRoot,
      '--source-workspace', source.workspaceRoot, '--services', services, '--model', 'python-plugin-fixture', '--provenance', 'synthetic-fixture', '--source-stopped'];
    await command(python, [...pilotArgs, '--destination', join(folder, 'pilot')], environment);
    const packageRoot = join(installation, 'python'), record = join(packageRoot, 'fixture_python_entrypoint-1.0.dist-info');
    await mkdir(record);
    await cp(fileURLToPath(new URL('./python-tool-plugin-fixture.py', import.meta.url)), join(packageRoot, 'fixture_python_entrypoint.py'));
    await writeFile(join(record, 'METADATA'), 'Metadata-Version: 2.1\nName: fixture-python-entrypoint\nVersion: 1.0\n');
    await writeFile(join(record, 'entry_points.txt'), '[nanobot.tools]\nfixture_entrypoint = fixture_python_entrypoint:FixtureEntryPointTool\n');
    async function rejected(executable: string, args: string[]) {
      const process = spawn(executable, args, { cwd: folder, env: environment });
      let output = '';
      process.stdout.on('data', bytes => { output += bytes; });
      process.stderr.on('data', bytes => { output += bytes; });
      const [status] = await once(process, 'close');
      assert.ok(typeof status === 'number' && status !== 0, output);
      assert.match(output, /nanobot\.tools[\s\S]*--runtime python/u);
    }
    const home = ['--home', source.configRoot];
    await rejected(entry, [...home, 'gateway', '--foreground', '--config', configPath]);
    await rejected(entry, ['gateway', '--runtime', 'typescript', '--pilot-profile', profile, '--foreground']);
    await rejected(python, [...pilotArgs, '--destination', join(folder, 'refused-pilot')]);
    assert.equal(requests, 0);

    const service = await command(entry, [...home, 'gateway', 'install-service', '--config', configPath, '--port', String(healthPort), '--manager', 'systemd', '--dry-run'], environment);
    const execStart = service.split('\n').find(line => line.startsWith('ExecStart='))?.slice('ExecStart='.length);
    assert.ok(execStart, service);
    const argv = execStart.split(/\s+/u);
    assert.deepEqual(argv.slice(-2), ['--runtime', 'python']);
    let diagnostics = '';
    child = spawn(argv[0], argv.slice(1), { cwd: folder, env: environment });
    child.stderr.on('data', bytes => { diagnostics += bytes; });
    child.stdout.on('data', bytes => { diagnostics += bytes; });
    async function until<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
      for (let attempt = 0; attempt < 600; attempt++) {
        if (child?.exitCode != null) assert.fail(diagnostics);
        if (errors.length) throw errors[0];
        const result = await read();
        if (result !== undefined) return result;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.fail('Python plugin gateway did not settle. ' + diagnostics);
    }
    const origin = 'http://127.0.0.1:' + webPort;
    const auth = await until(async () => {
      const response = await fetch(origin + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + secret }, signal: AbortSignal.timeout(500) }).catch(() => undefined);
      return response?.ok ? response.json() : undefined;
    });
    const socket = peer = new WebSocket(origin.replace('http:', 'ws:') + '/ws?token=' + auth.token), frames: ConfigObject[] = [];
    socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
    await until(() => frames.find(frame => frame.event === 'ready'));
    for (const mode of ['success', 'failure']) {
      socket.send(JSON.stringify({ type: 'message', chat_id: 'python-plugin-' + mode, turn_id: 'plugin-' + mode, content: 'Run fixture ' + mode, webui: true }));
      await until(() => frames.find(frame => frame.turn_id === 'plugin-' + mode && frame.event === 'turn_end'));
      assert.equal(frames.some(frame => frame.turn_id === 'plugin-' + mode && frame.event === 'error'), false);
    }
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0], 'Synthetic entry-point success');
    assert.match(receipts[1], /^Error: synthetic entry-point failure\n\n\[Consider this result/u);
    assert.equal(requests, 4);
    peer.close();
    await stop(child);
    child = undefined;

    const gatewayReceipt = join(source.configRoot, '.config.json.python-tools.json');
    assert.deepEqual(JSON.parse(await readFile(gatewayReceipt, 'utf8')), ['fixture_entrypoint']);
    const sdkConfigRoot = join(folder, 'sdk-config');
    await mkdir(sdkConfigRoot, { mode: 0o700 });
    const sdkConfig = join(sdkConfigRoot, 'config.json');
    const sdkReceipt = join(sdkConfigRoot, '.config.json.python-tools.json');
    await cp(configPath, sdkConfig);
    const sdkScript = [
      'import asyncio, json, sys',
      'from nanobot.agent.hook import AgentHook',
      'from nanobot.nanobot import Nanobot',
      'class Observe(AgentHook):',
      '    async def before_execute_tool(self, context, tool_call, tool, params):',
      '        seen.append(tool_call.name)',
      '    async def after_execute_tool(self, context, tool_call, tool, params, result):',
      '        seen.append(str(result))',
      'seen = []',
      'try:',
      '    Nanobot.from_config(sys.argv[2])',
      'except ValueError as exc:',
      '    assert "owned by the TypeScript pilot" in str(exc)',
      'else:',
      '    raise AssertionError("SDK opened a copied pilot")',
      'async def main():',
      '    async with Nanobot.from_config(sys.argv[1]) as bot:',
      '        result = await bot.run("Run fixture success through the SDK", hooks=[Observe()])',
      '        print(json.dumps({"content": result.content, "tools": result.tools_used, "hooks": seen}))',
      'asyncio.run(main())',
    ].join('\n');
    const sdk = await command(python, ['-IB', '-c', sdkScript, sdkConfig, join(folder, 'pilot/config/config.json')], environment);
    assert.deepEqual(JSON.parse(sdk.trim().split('\n').at(-1)!), {
      content: 'Python entry-point reply', tools: ['fixture_entrypoint'],
      hooks: ['fixture_entrypoint', 'Synthetic entry-point success'],
    });
    assert.equal(requests, 6);

    const observed = await readFile(sdkReceipt, 'utf8');
    assert.deepEqual(JSON.parse(observed), ['fixture_entrypoint']);
    await rename(record, join(folder, 'removed-distribution-metadata'));
    const sdkPilotArgs = pilotArgs.map(arg => arg === source.configRoot ? sdkConfigRoot : arg);
    await rejected(python, [...sdkPilotArgs, '--destination', join(folder, 'refused-recorded-pilot')]);
    async function refusesMissingDependency(executable: string, args: string[]) {
      await assert.rejects(command(executable, args, environment), /Required nanobot\.tools entry points are unavailable: fixture_entrypoint/u);
    }
    await refusesMissingDependency(entry, [...home, 'gateway', '--runtime', 'python', '--foreground', '--config', configPath]);
    await refusesMissingDependency(python, ['-IB', '-c', sdkScript, sdkConfig, join(folder, 'pilot/config/config.json')]);
    assert.equal(await readFile(gatewayReceipt, 'utf8'), observed);
    assert.equal(await readFile(sdkReceipt, 'utf8'), observed);
    assert.equal(requests, 6);
  } finally {
    peer?.close();
    if (child) await stop(child);
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(folder, { recursive: true, force: true });
  }
  t.diagnostic('Installed Python CLI and service runtime selection, real distribution discovery and success/failure tool calls, in-process SDK hooks, and TypeScript creation and launch refusal');
});
