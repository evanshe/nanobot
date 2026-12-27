import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';
import { MemoryJournal } from '../src/agent/memory-journal.ts';
import type { ConfigObject } from '../src/config/decoder.ts';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { SqliteDriver } from '../src/session/sqlite.ts';

test('Dream reads its frozen paginated journal, drains concurrent runs and recovers only owned writes', { timeout: 40_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-dream-engine-'));
  const source = { workspaceRoot: join(directory, 'source-workspace'), configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state') };
  const target = { workspaceRoot: join(directory, 'workspace'), configRoot: join(directory, 'config'), stateRoot: join(directory, 'state') };
  for (const path of Object.values(source)) await mkdir(path);
  let mode: 'incomplete' | 'complete' = 'incomplete', calls = 0;
  const notesPath = join(target.workspaceRoot, 'USER.md'), cursorPath = join(target.workspaceRoot, 'memory/.dream_cursor');
  let entered = () => {}, release = () => {};
  const firstRequest = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let firstCapture = true;
  const server = createServer((request, response) => {
    void (async () => {
      let encoded = '';
      for await (const bytes of request) encoded += bytes;
      const body: { messages: ConfigObject[]; tools: ConfigObject[] } = JSON.parse(encoded);
      calls++;
      assert.deepEqual(body.tools.map(tool => (tool.function as ConfigObject).name), ['read_file', 'write_file', 'edit_file', 'apply_patch']);
      const transcript = body.messages.filter(message => message.role === 'tool');
      const instructions = String(body.messages[0].content);
      const pages = Number(/Read all (\d+) pages/u.exec(instructions)?.[1]);
      assert.ok(pages > 0);
      if (mode === 'complete' && firstCapture) {
        firstCapture = false;
        assert.equal(pages, 2);
        entered();
        await gate;
      }
      let tool: { name: string; args: ConfigObject } | undefined;
      if (mode === 'incomplete' && !transcript.length) tool = { name: 'write_file', args: { path: 'USER.md', content: 'must not be committed' } };
      if (mode === 'complete') {
        if (transcript.length < pages) tool = { name: 'read_file', args: { path: 'memory/history.jsonl', page: transcript.length + 1 } };
        else if (transcript.length === pages) {
          const text = JSON.stringify(transcript);
          if (pages === 2) { assert.match(text, /EARLY_SYNTHETIC_MARKER/u); assert.doesNotMatch(text, /LATE_SYNTHETIC_MARKER/u); }
          else assert.match(text, /LATE_SYNTHETIC_MARKER/u);
          tool = { name: 'apply_patch', args: { edits: [{ path: 'USER.md', action: 'add', new_text: pages === 2 ? 'first owned note' : 'second owned note' }] } };
        }
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = tool ? { tool_calls: [{ index: 0, id: 'dream-tool-' + calls, function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { content: 'Dream finished.' };
      response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: tool ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
    })().catch(error => response.destroy(error));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const options = { enabled: true, dreamFixture: true, source, target, secret: 'synthetic-dream-engine', version: '0.4.2', providerBase: `http://127.0.0.1:${address.port}/v1`, model: 'synthetic-dream', apiKey: 'SYN_DREAM_KEY' };
  let runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>> | undefined, journal: MemoryJournal | undefined;
  const close = async () => { await runtime?.close(); runtime = undefined; await journal?.close(); journal = undefined; };
  const start = async () => {
    runtime = await startIsolatedDevelopmentGateway(options);
    journal = await MemoryJournal.open(target.workspaceRoot, { allowedRoot: target.workspaceRoot, stateDirectory: target.stateRoot });
    assert.ok(runtime.internal.dream);
    return runtime.internal.dream;
  };
  try {
    let dream = await start();
    assert.equal(await journal!.append('EARLY_SYNTHETIC_MARKER ' + 'a'.repeat(5000), { maxChars: 8000 }), 1);
    assert.match((await dream.run('manual')).incomplete ?? '', /history range/u);
    await assert.rejects(readFile(notesPath), { code: 'ENOENT' });
    await assert.rejects(readFile(cursorPath), { code: 'ENOENT' });
    await close();

    mode = 'complete';
    dream = await start();
    const firstRun = dream.run('manual');
    await firstRequest;
    const runningCalls = calls;
    assert.equal(await journal!.append('LATE_SYNTHETIC_MARKER'), 2);
    const secondRun = dream.run('scheduled');
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(calls, runningCalls);
    release();
    const [first, second] = await Promise.all([firstRun, secondRun]);
    assert.ok(first.revision && second.revision);
    assert.equal(await readFile(notesPath, 'utf8'), 'first owned note\nsecond owned note\n');
    assert.equal(await readFile(cursorPath, 'utf8'), '2');
    assert.deepEqual(await dream.run('scheduled'), { hadInput: false, changed: false });
    assert.deepEqual((await dream.revisions()).map(row => row.id), [second.revision.id, first.revision.id]);
    await assert.rejects(dream.restore(first.revision.id), /changed during the run/u);
    assert.equal((await dream.restore(second.revision.id))?.operation, 'restore');
    assert.equal(await readFile(notesPath, 'utf8'), 'first owned note\n');
    const total = calls;
    const changes = [
      { path: 'SOUL.md', before: null, after: 'recovered text' },
      { path: 'memory/wiki/recovered.md', before: null, after: 'recovered wiki' },
    ];
    const time = '2030-01-01T00:00:00.000Z', operation = 'scheduled';
    const id = createHash('sha256').update(JSON.stringify([time, operation, changes])).digest('hex');
    assert.equal(await journal!.append('SYNTHETIC_RECOVERY_INPUT'), 3);
    await close();
    await writeFile(join(target.workspaceRoot, 'SOUL.md'), 'recovered text');
    const statePath = join(target.stateRoot, 'dream-state.json'), state = JSON.parse(await readFile(statePath, 'utf8'));
    await writeFile(statePath, JSON.stringify({ ...state, pending: { cursor: 3, revision: { id, time, operation, changes } } }));
    dream = await start();
    assert.equal(await readFile(join(target.workspaceRoot, 'memory/wiki/recovered.md'), 'utf8'), 'recovered wiki');
    assert.equal(await readFile(cursorPath, 'utf8'), '3');
    assert.equal(JSON.parse(await readFile(statePath, 'utf8')).pending, undefined);
    assert.equal((await dream.revisions())[0].id, id);
    assert.equal(calls, total);
    const ledger = await SqliteDriver.open(join(target.configRoot, 'llm_usage.sqlite3'));
    try {
      const rows = await ledger.read(transaction => transaction.all('SELECT DISTINCT source FROM llm_calls'));
      assert.deepEqual(rows.map(row => row.source), ['dream']);
    } finally { await ledger.close(); }
    const bridge = await startInternalWebUIBridge(runtime!);
    const bootstrap = await (await fetch(bridge.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + options.secret } })).json();
    const peer = new WebSocket(bridge.url.replace('http:', 'ws:') + '/ws?token=' + bootstrap.token), frames: ConfigObject[] = [];
    peer.on('message', data => frames.push(JSON.parse(data.toString())));
    async function waitFor(accept: (frame: ConfigObject) => boolean) {
      const finish = Date.now() + 5000;
      while (true) {
        const frame = frames.find(accept);
        if (frame) return frame;
        assert.ok(Date.now() < finish, JSON.stringify(frames));
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    try {
      await once(peer, 'open');
      peer.send(JSON.stringify({ type: 'new_chat' }));
      const attached = await waitFor(frame => frame.event === 'attached');
      peer.send(JSON.stringify({ type: 'message', chat_id: attached.chat_id, turn_id: 'dream:empty', content: '/dream', webui: true }));
      const ack = await waitFor(frame => frame.turn_id === 'dream:empty' && frame.event === 'message');
      assert.equal(ack.text, 'Dreaming...');
      const notification = await waitFor(frame => String(frame.turn_id).startsWith('command-result:'));
      assert.match(String(notification.text), /no conversation history/u);
      const setting = { type: 'webui_request', request_id: 'dream:enable', action: 'settings.runtime_config.update', payload: { values: { 'agents.defaults.dream.enabled': true } } };
      peer.send(JSON.stringify({ ...setting, request_id: 'dream:denied', payload: { values: { ...setting.payload.values, 'agents.defaults.langfuse_enabled': true } } }));
      assert.equal((await waitFor(frame => frame.request_id === 'dream:denied')).ok, false);
      peer.send(JSON.stringify(setting));
      const saved = await waitFor(frame => frame.request_id === 'dream:enable');
      assert.equal(saved.ok, true, JSON.stringify(saved.error));
      assert.equal((saved.result as ConfigObject).requires_restart, true);
    } finally { peer.terminate(); await bridge.close(); }
  } finally {
    release();
    await close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
