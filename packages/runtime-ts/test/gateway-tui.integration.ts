import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, copyFile, chmod, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import type { ConfigObject } from '@nanobot/runtime';
for (const [fallback, references] of [[false, false], [true, false], [false, true]]) test(`same-checkout compiled TUI installs privately, renders ${references ? 'a real session-reference menu and turn' : fallback ? 'a configured fallback' : 'a real turn'} and resumes without execution`, { timeout: 90000 }, async t => {
  assert.equal(process.platform, 'linux'); assert.equal(process.arch, 'x64');
  const root = fileURLToPath(new URL('../../../', import.meta.url)), directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-tui-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const installation = join(directory, 'installation'), executable = join(installation, 'bin', 'nanobot-tui'); await mkdir(join(installation, 'bin'), { recursive: true, mode: 0o700 });
  const artifact = join(root, 'tui/dist/nanobot-tui-linux-x64'), manifest = JSON.parse(await readFile(artifact + '.size.json', 'utf8')); assert.equal(manifest.bunVersion, '1.3.13'); await copyFile(artifact, executable); await chmod(executable, 0o700); const digest = createHash('sha256'); for await (const bytes of createReadStream(executable)) digest.update(bytes); assert.equal(digest.digest('hex'), manifest.sha256);
  const protocol = spawnSync(executable, ['--desktop-protocol'], { encoding: 'utf8', cwd: installation, env: { PATH: '/usr/bin:/bin', HOME: installation } }); assert.equal(protocol.status, 0, protocol.stderr); assert.equal(protocol.stdout, '1\n');
  const version = (await readFile(join(root, 'pyproject.toml'), 'utf8')).match(/^version = "([^"]+)"/m)?.[1]; assert.ok(version);
  const source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'config'), stateRoot: join(directory, 'state'), workspaceRoot: join(directory, 'workspace') }; for (const path of Object.values(source)) await mkdir(path);
  const requests: ConfigObject[] = [], provider = createServer((request, response) => { void (async () => { let body = ''; for await (const bytes of request) body += bytes; const parsed = JSON.parse(body); requests.push(parsed); if (fallback) { assert.equal(request.headers.authorization, 'Bearer SYNTH_INSTALLED_TUI_PROVIDER_PRIVATE'); if (parsed.model === 'synthetic-model') { response.writeHead(429, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ error: { code: 'insufficient_quota', type: 'insufficient_quota', message: 'synthetic primary quota' } })); return; } } response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: references && requests.length === 2 ? 'synthetic installed TUI reference answer' : 'synthetic installed TUI answer' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`); })().catch(error => response.destroy(error)); }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); const address = provider.address(); if (!address || typeof address === 'string') throw new Error('missing provider');
  const options = { enabled: true, source, target, secret: 'synthetic', version, ...(fallback ? { apiKey: 'SYNTH_INSTALLED_TUI_PROVIDER_PRIVATE' } : {}), providerBase: `http://127.0.0.1:${address.port}/v1`, model: 'synthetic-model' };
  async function launch() {
    const processChild = spawn(process.execPath, [fileURLToPath(new URL('./gateway-tui-process.ts', import.meta.url))], { cwd: directory, env: { PATH: '/usr/bin:/bin', HOME: directory, USERPROFILE: directory } });
    let errors = ''; processChild.stderr.on('data', bytes => { errors += bytes; });
    const lines = createInterface({ input: processChild.stdout }), exited = once(processChild, 'close'), first = once(lines, 'line');
    processChild.stdin.write(JSON.stringify(options) + '\n');
    const [line] = await Promise.race([first, exited.then(([code]) => { throw new Error(`backend exited before ready (${code}): ${errors}`); })]);
    const ready = JSON.parse(line); assert.equal(ready.event, 'listening'); assert.notEqual(ready.pid, process.pid);
    let closing: Promise<void> | undefined;
    return { url: ready.url as string, dataUrl: ready.dataUrl as string, pid: ready.pid as number,
      async dataPaths(): Promise<string[]> { const reply = once(lines, 'line'); processChild.stdin.write(JSON.stringify({ type: 'paths' }) + '\n'); const [line] = await reply; const value = JSON.parse(line); assert.equal(value.event, 'paths'); return value.paths; },
      close(): Promise<void> { return closing ??= (async () => { processChild.stdin.end(JSON.stringify({ type: 'shutdown' }) + '\n'); const [code] = await exited; lines.close(); assert.equal(code, 0, errors); })(); }
    };
  }
  let backend = await launch(); const initialBackendPid = backend.pid;
  try {
    const until = async (check: () => boolean) => { const deadline = Date.now() + 5000; while (!check()) { if (Date.now() > deadline) throw new Error('TUI fixture settings request timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
    if (fallback) {
      const issued = await (await fetch(backend.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(), socket = new WebSocket(backend.url.replace('http:', 'ws:') + '/ws?token=' + issued.token), frames: ConfigObject[] = []; socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
      try { await until(() => frames.some(frame => frame.event === 'ready')); for (const [request_id, action, payload] of [['installed:migrate', 'settings.model_configuration.migrate', {}], ['installed:backup', 'settings.model_configuration.create', { name: 'Installed backup', provider: 'openai', model: 'synthetic-installed-backup', max_tokens: 55, context_window_tokens: 32768, temperature: 0.4, reasoning_effort: null, include_usage: false, append_to_order: true }]] as [string, string, ConfigObject][]) { socket.send(JSON.stringify({ type: 'webui_request', request_id, action, payload })); await until(() => frames.some(frame => frame.request_id === request_id)); const result = frames.find(frame => frame.request_id === request_id)!; assert.equal(result.ok, true, JSON.stringify(result)); assert.equal((result.result as ConfigObject).requires_restart, false); } assert.equal(requests.length, 0); }
      finally { socket.terminate(); }
    }
    const priorBootstrap = await (await fetch(backend.dataUrl + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json();
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-tui-client.py', import.meta.url))], { cwd: directory, env: { PATH: '/usr/bin:/bin', PYTHONPATH: root, HOME: directory } });
    let output = '', errors = '', restartFailure: unknown, restartTask: Promise<void> | undefined, modelTask: Promise<void> | undefined;
    child.stderr.on('data', bytes => { errors += bytes; });
    child.stdout.on('data', bytes => {
      output += bytes;
      if (fallback && !modelTask && output.split('\n').some(line => line.includes('"stage5Phase": "runtime-model"'))) {
        modelTask = (async () => {
          assert.equal(requests.length, 0);
          const bootstrap = await (await fetch(backend.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(), socket = new WebSocket(backend.url.replace('http:', 'ws:') + '/ws?token=' + bootstrap.token), frames: ConfigObject[] = [];
          socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
          try { await until(() => frames.some(frame => frame.event === 'ready')); socket.send(JSON.stringify({ type: 'webui_request', request_id: 'installed:live-rename', action: 'settings.model_configuration.update', payload: { name: 'synthetic-model', new_name: 'Installed primary' } })); await until(() => frames.some(frame => frame.event === 'webui_response' && frame.request_id === 'installed:live-rename')); assert.equal(frames.find(frame => frame.request_id === 'installed:live-rename')?.ok, true); }
          finally { socket.terminate(); }
          assert.equal(requests.length, 0); child.stdin.write(JSON.stringify({ preset: 'Installed primary' }) + '\n');
        })().catch(error => { restartFailure = error; child.kill(); });
      }
      if ((fallback || references) && !restartTask && output.split('\n').some(line => line.includes('"stage5Phase": "restart"'))) {
        restartTask = (async () => {
          assert.equal(requests.length, 2);
          await backend.close();
          backend = await launch(); assert.notEqual(backend.pid, initialBackendPid);
          const fresh = await (await fetch(backend.dataUrl + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json();
          assert.notEqual(fresh.terminal.gatewayId, priorBootstrap.terminal.gatewayId);
          assert.equal((await fetch(backend.dataUrl + '/api/settings', { headers: { Authorization: `Bearer ${priorBootstrap.api_token}` } })).status, 401);
          assert.equal(requests.length, 2);
          child.stdin.end(JSON.stringify({ url: backend.url }) + '\n');
        })().catch(error => { restartFailure = error; child.kill(); });
      }
    });
    const initial = JSON.stringify({ url: backend.url, installation, executable, profile: join(directory, 'profile'), workspace: target.workspaceRoot, version, restart: fallback || references, sessionReferenceSelection: references, runtimeModelChange: fallback, sessionModelSelection: fallback }) + '\n';
    if (fallback || references) child.stdin.write(initial); else child.stdin.end(initial);
    const [status] = await once(child, 'close'); await modelTask; await restartTask; if (restartFailure) throw restartFailure;
    assert.equal(status, 0, errors); const result = JSON.parse(output.trim().split('\n').at(-1)!); assert.equal(result.firstRendered, true); assert.equal(result.runtimeModelRendered, fallback); assert.equal(result.runtimeModelMenuRendered, fallback); assert.equal(result.sessionModelRendered, fallback); assert.equal(result.resumedRendered, true); assert.equal(result.backendRestarted, fallback || references); assert.equal(result.sessionReferenceRendered, references); assert.deepEqual(result.exitCodes, references ? [0, 0, 0] : [0, 0]); assert.equal(requests.length, fallback || references ? 2 : 1); assert.equal(requests[0].tools, undefined); assert.match(JSON.stringify(requests[0].messages), /synthetic installed TUI input/); assert.doesNotMatch(JSON.stringify(requests[0].messages), /\/model|Switched model preset/);
    const bootstrap = await (await fetch(backend.dataUrl + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(); assert.equal(bootstrap.terminal.webui.version, version); assert.deepEqual(bootstrap.terminal.webui.capabilities, []); const history = await (await fetch(backend.dataUrl + '/api/sessions/' + encodeURIComponent('websocket:' + result.chat_id) + '/webui-thread', { headers: { Authorization: `Bearer ${bootstrap.api_token}` } })).json(); assert.equal(history.events.filter((frame: ConfigObject) => frame.event === 'user_message').length, fallback ? 3 : 1); assert.equal(requests.length, fallback || references ? 2 : 1); const dataPaths = await backend.dataPaths(); assert.ok(dataPaths.some(path => path.endsWith('/webui-thread'))); assert.ok(dataPaths.includes('/api/settings')); const settings = await (await fetch(backend.dataUrl + '/api/settings', { headers: { Authorization: `Bearer ${bootstrap.api_token}` } })).json(); assert.equal(settings.agent.max_tokens, requests[0].max_tokens); assert.equal(settings.agent.temperature, requests[0].temperature); assert.equal(settings.agent.context_window_tokens, 200000); assert.equal(settings.requires_restart, false); if (fallback) { assert.deepEqual(settings.model_call_order, ['Installed primary', 'Installed backup']); assert.equal(requests[1].model, 'synthetic-installed-backup'); assert.equal(requests[1].max_tokens, 55); assert.equal(requests[1].temperature, 0.4); assert.equal(requests[1].reasoning_effort, undefined); assert.deepEqual(history.events.find((frame: ConfigObject) => frame.event === 'stream_end')?.response_sources, [{ provider: 'openai', model: 'synthetic-installed-backup', preset: 'Installed backup', fallback: true }]); const telemetry = await (await fetch(backend.dataUrl + '/api/sessions/' + encodeURIComponent('websocket:' + result.chat_id) + '/webui-thread?include_model_requests=1', { headers: { Authorization: `Bearer ${bootstrap.api_token}` } })).json(), completed = telemetry.events.find((frame: ConfigObject) => frame.event === 'model_request' && frame.phase === 'completed'); assert.equal(completed.request_usage.request_count, 2); assert.equal(completed.context_window_tokens, 32768); assert.doesNotMatch(JSON.stringify([history, telemetry, settings]), /SYNTH_INSTALLED_TUI_PROVIDER_PRIVATE/); } if (references) { assert.notEqual(result.chat_id, result.reference_source_chat_id); assert.equal(requests[1].tools, undefined); assert.match(JSON.stringify(requests[1].messages), /persisted session references/); assert.match(JSON.stringify(requests[1].messages), /synthetic installed TUI reference input/); assert.doesNotMatch(JSON.stringify(requests[1].messages), /synthetic installed TUI input/); const sessions = await (await fetch(backend.dataUrl + '/api/sessions', { headers: { Authorization: `Bearer ${bootstrap.api_token}` } })).json(), sourceRow = sessions.sessions.find((row: ConfigObject) => row.key === 'websocket:' + result.reference_source_chat_id); assert.equal(sessions.sessions.length, 2); assert.equal(sourceRow.handle.name, result.reference_name); const input = history.events.find((frame: ConfigObject) => frame.event === 'user_message'); assert.deepEqual(input.session_mentions, [{ ...sourceRow.handle, session_key: sourceRow.key, title: sourceRow.title }]); assert.match(input.text, new RegExp('@' + result.reference_name)); } t.diagnostic(JSON.stringify({ version, bunVersion: manifest.bunVersion, installedBytes: manifest.bytes, fallback, sessionReferenceRendered: result.sessionReferenceRendered, runtimeModelRendered: result.runtimeModelRendered, runtimeModelMenuRendered: result.runtimeModelMenuRendered, sessionModelRendered: result.sessionModelRendered, backendRestarted: fallback || references, physicalRequests: requests.length, backendPid: backend.pid, initialBackendPid, dataPaths }));
  } finally { await backend.close(); provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); }
});
