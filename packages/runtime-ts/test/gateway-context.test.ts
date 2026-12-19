import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { GatewayReads, openSessionStore, startGatewayHttp } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
test('authenticated session context matches Python public replay, archive preview and strict saved usage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-context-')), workspace = join(directory, 'workspace'); await mkdir(workspace);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'sessions') }), key = 'websocket:synthetic';
  const session = await store.state.get(key); session.messages.push({ role: 'user', content: 'archived' }, { role: 'assistant', content: 'archived answer' }, { role: 'tool', tool_call_id: 'orphan', content: 'skip orphan' }, { role: 'user', content: 'synthetic user\n\nSYNTH_RUNTIME_SECRET', _runtime_context: { version: 1, suffix: 'SYNTH_RUNTIME_SECRET' } }, { role: 'assistant', content: null, tool_calls: [{ id: 'tool:1', type: 'function', function: { name: 'synthetic_tool', arguments: '{}' } }], reasoning_content: 'synthetic thought' }, { role: 'tool', tool_call_id: 'tool:1', name: 'synthetic_tool', content: 'synthetic result' }, { role: 'assistant', content: 'synthetic answer' }, { role: 'user', content: [{ type: 'text', text: 'synthetic image query' }, { type: 'image_attachment', id: 'never-read-this-file' }] }, { role: 'assistant', content: 'synthetic image answer' }, { role: 'user', content: 'SYNTH_COMMAND_SECRET', _command: true });
  session.lastArchived = 2; session.metadata._last_summary = { text: ' \u001c' + '摘要🙂'.repeat(1400) + '\u001c ', last_active: '2026-01-01T00:00:00' };
  const usage: ConfigObject = { input_tokens: 10, output_tokens: 5, total_tokens: 16, cache_read_tokens: 2, cache_write_tokens: 1, reported_tokens: 12, estimated_tokens: 4, source: 'mixed', generation_ms: 5, measured_output_tokens: 4, ttft_ms: 3, timed_requests: 1, context_tokens: 10, request_count: 2 };
  session.metadata._last_usage = usage; await store.state.prepareInput(session);
  const privateSession = await store.state.get('websocket:private'); privateSession.metadata.session_type = 'subagent'; await store.state.prepareInput(privateSession);
  const gateway = await startGatewayHttp({ secret: 'synthetic', version: 'same-release', reads: new GatewayReads(store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }) });
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  try {
    const bootstrap = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic' } })).json(), path = gateway.url + '/api/sessions/' + encodeURIComponent(key) + '/context', headers = { Authorization: `Bearer ${bootstrap.api_token}` };
    assert.equal((await fetch(path)).status, 401); assert.equal((await fetch(path, { headers: { Authorization: 'Bearer synthetic' } })).status, 401);
    for (const stored of [usage, { ...usage, source: 'reported' }, { ...usage, input_tokens: true }, { ...usage, cache_read_tokens: 11 }, { ...usage, extra: 1 }]) {
      await store.state.mutateMetadata(key, metadata => { metadata._last_usage = stored; });
      const snapshot = (await store.state.read(key))!, child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-context-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify(snapshot)); const [status] = await once(child, 'close'); assert.equal(status, 0, errors);
      const response = await fetch(path, { headers }); assert.equal(response.status, 200); const actual = await response.json(); assert.deepEqual(actual, JSON.parse(output)); assert.equal(actual.archived_summary.length > 4000, true); assert.equal(actual.estimated_session_tokens, actual.estimated_replay_tokens + actual.estimated_summary_tokens);
    }
    for (const missing of ['websocket:missing', 'websocket:private', 'cli:private']) assert.equal((await fetch(gateway.url + '/api/sessions/' + encodeURIComponent(missing) + '/context', { headers })).status, 404);
    assert.equal((await store.state.listSessions()).length, 2); assert.equal((await fetch(path, { headers, method: 'POST' })).status, 405);
  } finally { await gateway.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
