import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';
import { loadConfig } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
test('opt-in development composition launches independently and Python/TS clients recover one real local-provider turn', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-development-')), source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') }, target = { configRoot: join(directory, 'target-config'), stateRoot: join(directory, 'target-state'), workspaceRoot: join(directory, 'target-workspace') };
  for (const path of Object.values(source)) await mkdir(path); await writeFile(join(source.configRoot, 'config.json'), '{"synthetic":"source canary"}'); await writeFile(join(source.workspaceRoot, 'AGENTS.md'), 'SYNTH_SOURCE_PRIVATE_MARKER');
  const requests: ConfigObject[] = [], provider = createServer((request, response) => {
    void (async () => { let body = ''; for await (const bytes of request) body += bytes; assert.equal(request.url, '/v1/chat/completions'); assert.equal(request.headers.authorization, 'Bearer synthetic-provider-key'); requests.push(JSON.parse(body)); response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const delta of [{ reasoning_content: 'synthetic reasoning' }, { content: 'synthetic network answer' }]) response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
    })().catch(error => { response.destroy(error); });
  }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); const address = provider.address(); if (!address || typeof address === 'string') throw new Error('missing provider address');
  const options = { enabled: true, source, target, secret: 'synthetic-bootstrap-secret', version: 'synthetic-same-release', model: 'synthetic-model', apiKey: 'synthetic-provider-key', providerBase: `http://127.0.0.1:${address.port}/v1` }, root = fileURLToPath(new URL('../../../', import.meta.url));
  async function launch(reference = false) {
    const child = reference ? spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-python-process.py', import.meta.url))], { cwd: directory, env: { PATH: '', PYTHONPATH: root, HOME: join(directory, 'python-home'), NANOBOT_HOME: join(directory, 'python-home') } }) : spawn(process.execPath, [fileURLToPath(new URL('./gateway-process.ts', import.meta.url))], { cwd: directory, env: { PATH: dirname(process.execPath), HOME: directory, USERPROFILE: directory } }); let errors = ''; child.stderr.on('data', data => { errors += data; });
    const lines = createInterface({ input: child.stdout }), exited = once(child, 'close'), listening = once(lines, 'line'); child.stdin.write(JSON.stringify(reference ? { root: join(directory, 'python-reference'), providerBase: options.providerBase, secret: options.secret } : options) + '\n');
    let line: string; try { [line] = await Promise.race([listening, exited.then(([status]) => { throw new Error(`gateway exited before listening (${status}): ${errors}`); })]); } catch (error) { child.kill(); child.stdin.destroy(); lines.close(); await exited.catch(() => {}); throw error; }
    const ready = JSON.parse(line); let closing: Promise<void> | undefined;
    return { child, ready, close(): Promise<void> { closing ??= (async () => { if (child.exitCode !== null || child.signalCode !== null) { assert.equal(child.exitCode, 0, errors); return; } child.stdin.end(JSON.stringify({ type: 'shutdown' }) + '\n'); const [status] = await exited; lines.close(); assert.equal(status, 0, errors); })(); return closing; } };
  }
  async function python(url: string, action: string, chat_id?: string, expect_core = false) {
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-process-client.py', import.meta.url))], { cwd: directory, env: { PATH: '', PYTHONPATH: root, HOME: directory, USERPROFILE: directory } }); let output = '', errors = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; }); child.stdin.end(JSON.stringify({ url, action, chat_id, expect_core, secret: options.secret })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); return JSON.parse(output);
  }
  let running: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    await assert.rejects(startIsolatedDevelopmentGateway({ ...options, enabled: false }), /explicit opt-in/); await assert.rejects(startIsolatedDevelopmentGateway({ ...options, providerBase: 'http://example.invalid/v1' }), /loopback/); assert.equal((await readdir(directory)).includes('target-config'), false); assert.equal(requests.length, 0);
    running = await launch(); const first = await python(running.ready.url, 'chat'); assert.equal(requests.length, 1); assert.equal(requests[0].tools, undefined); assert.doesNotMatch(JSON.stringify(requests), /SYNTH_SOURCE_PRIVATE_MARKER/);
    for (const [index, turn] of first.turns.entries()) { assert.equal(turn.filter((frame: ConfigObject) => frame.event === 'user_message').length, index); assert.equal(turn.find((frame: ConfigObject) => frame.event === 'stream_end').text, 'synthetic network answer', JSON.stringify(turn)); assert.equal(turn.at(-1).outcome, 'completed'); }
    assert.deepEqual(first.history.events.map((frame: ConfigObject) => frame.event), ['user_message', 'reasoning_end', 'stream_end', 'turn_end']);
    const initialIdentity = running.ready.identity.gatewayId; await running.close(); running = await launch(); assert.notEqual(running.ready.identity.gatewayId, initialIdentity);
    assert.equal((await fetch(running.ready.url + '/api/sessions', { headers: { Authorization: `Bearer ${first.api_token}` } })).status, 401); const recovered = await python(running.ready.url, 'history', first.chat_id); assert.deepEqual(recovered.history, first.history); assert.equal(requests.length, 1);
    const issued = await (await fetch(running.ready.url + '/auth/token', { headers: { Authorization: `Bearer ${options.secret}` } })).json(), socket = new WebSocket(`${running.ready.url.replace('http:', 'ws:')}/ws?token=${issued.token}`); await once(socket, 'message'); const frames: ConfigObject[] = [];
    const done = new Promise<void>((resolve, reject) => { const timeout = setTimeout(() => reject(new Error('missing node-client terminal')), 5000); socket.on('message', bytes => { const frame = JSON.parse(bytes.toString()); frames.push(frame); if (frame.event === 'turn_end') { clearTimeout(timeout); resolve(); } }); }); socket.send(JSON.stringify({ type: 'message', chat_id: first.chat_id, turn_id: 'process:2', content: 'synthetic TypeScript process input' })); await done; socket.terminate(); assert.equal(frames.at(-1)?.outcome, 'completed'); assert.equal(requests.length, 2); assert.match(JSON.stringify(requests[1].messages), /synthetic Python process input/); assert.match(JSON.stringify(requests[1].messages), /synthetic TypeScript process input/);
    const config = await loadConfig(join(target.configRoot, 'config.json'), { home: target.configRoot, userHome: target.configRoot, env: {}, timezone: 'UTC' }); assert.equal(config.data.gateway.heartbeat.enabled, false); assert.equal(config.data.agents.defaults.dream.enabled, false); assert.equal(config.data.tools.exec.enable, false); assert.equal(Object.keys(config.data.tools.mcpServers).length, 0); assert.equal(config.data.tools.webuiAllowRemotePackageInstall, false); assert.equal(config.data.tools.restrictToWorkspace, true);
    assert.equal(await readFile(join(source.configRoot, 'config.json'), 'utf8'), '{"synthetic":"source canary"}'); assert.deepEqual(await readdir(source.stateRoot), []);
    await running.close(); running = await launch(true); const beforeReference = requests.length, reference = await python(running.ready.url, 'chat', undefined, true); assert.equal(requests.length, beforeReference + 1); assert.equal(requests.at(-1)?.tools, undefined);
    for (const [index, turn] of reference.turns.entries()) { assert.equal(turn.filter((frame: ConfigObject) => frame.event === 'user_message').length, index); assert.equal(turn.filter((frame: ConfigObject) => frame.event === 'delta').map((frame: ConfigObject) => frame.text).join(''), 'synthetic network answer'); assert.equal(turn.filter((frame: ConfigObject) => frame.event === 'stream_end').length, 1); assert.equal(turn.at(-1).event, 'turn_end'); assert.equal(turn.at(-1).outcome, undefined); }
    const display = (history: { events: ConfigObject[] }) => history.events.filter((frame: ConfigObject) => ['user_message', 'reasoning_end', 'stream_end', 'turn_end'].includes(String(frame.event))).map((frame: ConfigObject) => ({ event: frame.event, ...(typeof frame.text === 'string' ? { text: frame.text } : {}) }));
    assert.deepEqual(display(reference.history), display(first.history));
    const requestFacts = (turn: ConfigObject[]) => turn.filter(frame => frame.event === 'model_request').map(frame => ({ phase: frame.phase, sequence: frame.sequence, response_input_ids: frame.response_input_ids ?? [], request_usage: frame.request_usage === null ? null : { prompt_tokens: (frame.request_usage as ConfigObject).prompt_tokens, completion_tokens: (frame.request_usage as ConfigObject).completion_tokens, total_tokens: (frame.request_usage as ConfigObject).total_tokens, request_count: (frame.request_usage as ConfigObject).request_count } }));
    assert.equal(requestFacts(first.turns[0]).length, 2); assert.deepEqual(requestFacts(first.turns[0]), requestFacts(reference.turns[0]));
    await running.close(); running = await launch(true); const referenceRecovered = await python(running.ready.url, 'history', reference.chat_id, true); const { revision: _beforeRevision, ...beforeHistory } = reference.history, { revision: _afterRevision, ...afterHistory } = referenceRecovered.history; assert.deepEqual(afterHistory, beforeHistory); assert.equal(requests.length, beforeReference + 1);
  } finally { await running?.close(); provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});
