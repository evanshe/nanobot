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
import { dreamMemoryPath } from '../src/agent/dream-files.ts';
import { MemoryJournal } from '../src/agent/memory-journal.ts';
import type { ConfigObject } from '../src/config/decoder.ts';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { SqliteDriver } from '../src/session/sqlite.ts';

test('Dream reads its frozen paginated journal, drains concurrent runs and recovers only owned writes', { timeout: 40_000 }, async () => {
  assert.equal(dreamMemoryPath('memory/wiki/' + 'x'.repeat(217)), true);
  assert.equal(dreamMemoryPath('memory/wiki/' + 'x'.repeat(218)), false);
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-dream-engine-'));
  const source = { workspaceRoot: join(directory, 'source-workspace'), configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state') };
  const target = { workspaceRoot: join(directory, 'workspace'), configRoot: join(directory, 'config'), stateRoot: join(directory, 'state') };
  for (const path of Object.values(source)) await mkdir(path);
  let mode: 'incomplete' | 'complete' | 'conflict' | 'ancestor' = 'incomplete', calls = 0;
  const notesPath = join(target.workspaceRoot, 'USER.md'), cursorPath = join(target.workspaceRoot, 'memory/.dream_cursor');
  let entered = () => {}, release = () => {};
  const firstRequest = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let firstCapture = true, sawMemory = () => {}, resumeConflict = () => {};
  const memorySeen = new Promise<void>(resolve => { sawMemory = resolve; });
  const conflictGate = new Promise<void>(resolve => { resumeConflict = resolve; });
  const server = createServer((request, response) => {
    void (async () => {
      let encoded = '';
      for await (const bytes of request) encoded += bytes;
      const body: { messages: ConfigObject[]; tools: ConfigObject[] } = JSON.parse(encoded);
      calls++;
      const ordinary = body.messages.some(message => String(message.content).includes('synthetic ordinary edit during Dream'));
      if (!ordinary) assert.deepEqual(body.tools.map(tool => (tool.function as ConfigObject).name), ['read_file', 'write_file', 'edit_file', 'apply_patch']);
      const transcript = body.messages.filter(message => message.role === 'tool');
      const instructions = String(body.messages.find(message => message.role === 'user')?.content);
      if (calls === 1) {
        const system = String(body.messages[0].content);
        assert.equal(body.messages[0].role, 'system');
        for (const marker of ['SYNTHETIC_DREAM_AGENTS', 'SYNTHETIC_DREAM_SOUL', 'SYNTHETIC_DREAM_USER', 'SYNTHETIC_DREAM_MEMORY', 'Synthetic Dream skill summary']) {
          assert.ok(system.includes(marker));
          assert.equal(JSON.stringify(body.messages).split(marker).length, 2);
        }
        assert.doesNotMatch(system, /EARLY_SYNTHETIC_MARKER/u);
      }
      const pages = Number(/Read all (\d+) pages/u.exec(instructions)?.[1]);
      if (!ordinary) assert.ok(pages > 0);
      if (mode === 'complete' && firstCapture) {
        firstCapture = false;
        assert.equal(pages, 2);
        entered();
        await gate;
      }
      let tool: { name: string; args: ConfigObject } | undefined;
      if (mode === 'incomplete' && !transcript.length) tool = { name: 'write_file', args: { path: 'USER.md', content: 'must not be committed' } };
      if (ordinary && !transcript.length) tool = { name: 'write_file', args: { path: 'USER.md', content: 'ordinary edit B' } };
      if (!ordinary && mode === 'conflict') {
        if (!transcript.length) tool = { name: 'read_file', args: { path: 'memory/history.jsonl', page: 1 } };
        else if (transcript.length === 1) tool = { name: 'read_file', args: { path: 'USER.md' } };
        else if (transcript.length === 2) {
          assert.match(JSON.stringify(transcript[1]), /first owned note/u);
          sawMemory();
          await conflictGate;
          tool = { name: 'write_file', args: { path: 'USER.md', content: 'stale Dream edit C' } };
        }
      }
      if (!ordinary && mode === 'ancestor') {
        if (!transcript.length) tool = { name: 'read_file', args: { path: 'memory/history.jsonl', page: 1 } };
        else if (transcript.length === 1) tool = { name: 'apply_patch', args: { edits: [
          { path: 'memory/wiki/topic', action: 'add', new_text: 'ancestor' },
          { path: 'memory/wiki/topic/index.md', action: 'add', new_text: 'child' },
        ] } };
      }
      if (!ordinary && mode === 'complete') {
        if (transcript.length < pages) tool = { name: 'read_file', args: { path: 'memory/history.jsonl', page: transcript.length + 1 } };
        else if (transcript.length === pages) {
          const text = JSON.stringify(transcript);
          if (pages === 2) { assert.match(text, /EARLY_SYNTHETIC_MARKER/u); assert.doesNotMatch(text, /LATE_SYNTHETIC_MARKER/u); }
          else assert.match(text, /LATE_SYNTHETIC_MARKER/u);
          tool = { name: 'apply_patch', args: { edits: [{ path: 'USER.md', action: 'add', new_text: pages === 2 ? 'first owned note' : 'second owned note' }] } };
        }
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = tool ? { tool_calls: [{ index: 0, id: 'reused-provider-tool-id', function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { content: 'Dream finished.' };
      response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: tool ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
    })().catch(error => response.destroy(error));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const options = { enabled: true, dreamFixture: true, scopedFileTools: true, source, target, secret: 'synthetic-dream-engine', version: '0.4.2', providerBase: `http://127.0.0.1:${address.port}/v1`, model: 'synthetic-dream', apiKey: 'SYN_DREAM_KEY' };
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
    await mkdir(join(target.workspaceRoot, 'memory'), { recursive: true });
    await mkdir(join(target.workspaceRoot, 'skills/synthetic-dream'), { recursive: true });
    await mkdir(join(target.workspaceRoot, 'prompts'), { recursive: true });
    const promptPath = join(target.workspaceRoot, 'prompts/dream.md');
    await writeFile(promptPath, '  \n');
    assert.equal(await dream.initializePrompt(), true);
    assert.equal(await readFile(promptPath, 'utf8'), await dream.defaultPrompt() + '\n');
    assert.equal(await dream.initializePrompt(), false);
    await writeFile(join(target.workspaceRoot, 'AGENTS.md'), 'SYNTHETIC_DREAM_AGENTS');
    await writeFile(join(target.workspaceRoot, 'SOUL.md'), 'SYNTHETIC_DREAM_SOUL');
    await writeFile(notesPath, 'SYNTHETIC_DREAM_USER');
    await writeFile(join(target.workspaceRoot, 'memory/MEMORY.md'), 'SYNTHETIC_DREAM_MEMORY');
    await writeFile(join(target.workspaceRoot, 'skills/synthetic-dream/SKILL.md'), '---\nname: synthetic-dream\ndescription: Synthetic Dream skill summary\n---\nSkill instructions.\n');
    assert.equal(await journal!.append('EARLY_SYNTHETIC_MARKER ' + 'a'.repeat(5000), { maxChars: 8000 }), 1);
    assert.match((await dream.run('manual')).incomplete ?? '', /history range/u);
    assert.equal(await readFile(notesPath, 'utf8'), 'SYNTHETIC_DREAM_USER');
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
    assert.equal(await readFile(notesPath, 'utf8'), 'SYNTHETIC_DREAM_USER\nfirst owned note\nsecond owned note\n');
    assert.equal(await readFile(cursorPath, 'utf8'), '2');
    assert.deepEqual(await dream.run('scheduled'), { hadInput: false, changed: false });
    assert.deepEqual((await dream.revisions()).map(row => row.id), [second.revision.id, first.revision.id]);
    await assert.rejects(dream.restore(first.revision.id), /changed during the run/u);
    assert.equal((await dream.restore(second.revision.id))?.operation, 'restore');
    assert.equal(await readFile(notesPath, 'utf8'), 'SYNTHETIC_DREAM_USER\nfirst owned note\n');
    const total = calls;
    const changes = [
      { path: 'SOUL.md', before: 'SYNTHETIC_DREAM_SOUL', after: 'recovered text' },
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

      assert.equal(await journal!.append('SYNTHETIC_CONCURRENT_INPUT'), 4);
      mode = 'conflict';
      const concurrent = dream.run('manual');
      await memorySeen;
      peer.send(JSON.stringify({ type: 'message', chat_id: attached.chat_id, turn_id: 'dream:ordinary', content: 'synthetic ordinary edit during Dream', webui: true }));
      await waitFor(frame => frame.event === 'turn_end' && frame.turn_id === 'dream:ordinary');
      assert.equal(await readFile(notesPath, 'utf8'), 'ordinary edit B');
      resumeConflict();
      await assert.rejects(concurrent, /memory changed during the run/u);
      assert.equal(await readFile(notesPath, 'utf8'), 'ordinary edit B');
      assert.equal(await readFile(cursorPath, 'utf8'), '3');
      assert.equal(JSON.parse(await readFile(statePath, 'utf8')).pending, undefined);

      mode = 'ancestor';
      await assert.rejects(dream.run('manual'), /cannot also be ancestor directories/u);
      await assert.rejects(readFile(join(target.workspaceRoot, 'memory/wiki/topic')), { code: 'ENOENT' });
      assert.equal(JSON.parse(await readFile(statePath, 'utf8')).pending, undefined);
      assert.equal(await readFile(cursorPath, 'utf8'), '3');
    } finally { peer.terminate(); await bridge.close(); }
    const badChanges = [
      { path: 'memory/wiki/topic', before: null, after: 'ancestor' },
      { path: 'memory/wiki/topic/index.md', before: null, after: 'child' },
    ];
    const badId = createHash('sha256').update(JSON.stringify([time, operation, badChanges])).digest('hex');
    await close();
    const healthyState = JSON.parse(await readFile(statePath, 'utf8'));
    const corrupted = JSON.stringify({ ...healthyState, pending: { cursor: 4, revision: { id: badId, time, operation, changes: badChanges } } });
    await writeFile(statePath, corrupted);
    dream = await start();
    assert.ok(await fetch(runtime!.gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + options.secret } }).then(response => response.ok));
    await assert.rejects(dream.run('manual'), /cannot also be ancestor directories/u);
    assert.equal(await readFile(statePath, 'utf8'), corrupted);
    assert.equal(await readFile(cursorPath, 'utf8'), '3');
  } finally {
    release(); resumeConflict();
    await close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
