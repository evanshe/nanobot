import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { InboundMessage, SqliteDriver, SessionRepository, SessionState, startGatewayHttp } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { GatewayReads } from '../src/gateway/reads.ts';
import { allocateSessionHandles, normalizeSessionHandle, sessionHandleForName } from '../src/session/handles.ts';

test('canonical handles and allocation match actual Python, with atomic owner writes and journal-preserving authenticated list reads', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-handles-')), workspace = join(directory, 'workspace'); await mkdir(workspace);
  const open = async () => { const driver = await SqliteDriver.open(join(directory, 'sessions.sqlite3')); await driver.initializeSchema(); const repository = new SessionRepository(driver), state = new SessionState(repository); return { repository, state, close: () => state.close() }; };
  const store = await open(), rows = [
    { key: 'websocket:a', metadata: { session_handle: ' @BIME ', title: 'Synthetic retained title' } },
    { key: 'websocket:b', metadata: { session_handle: 'bime' } },
    { key: 'websocket:c', metadata: { _webui_preset_draft: true } },
    { key: 'websocket:d', metadata: { session_type: 'private-synthetic', session_handle: 'bime' } },
    { key: 'websocket:e', metadata: { session_handle: { id: 'fake', name: 'legacy-object' } } },
    { key: 'cli:synthetic', metadata: {} },
  ].sort((a, b) => a.key.localeCompare(b.key));
  const names = ['bime', ' @BIME ', '@@bime', 'ßabcd', 'ſabc', 'ẞabc', 'Kabc', 'ﬀabc', 'ﬁabc', 'ﬂabc', 'ﬃabc', 'ﬄabc', 'ﬅabc', 'ﬆabc', '三字名', 'abc', 'abcdefghijklmnop', 'abcdefghijklmnopq', 'a_b_c', '\u001cbime\u001f'];
  const cases = [[], rows.map(row => ({ ...row, created_at: '2024-01-01' })), ...Array.from({ length: 16 }, (_, count) => Array.from({ length: count * 3 + 1 }, (_, index) => ({ key: `websocket:${String(index).padStart(3, '0')}`, created_at: index % 2 ? '2024-01-02' : '2024-01-01', metadata: { session_handle: index % 3 ? undefined : 'bime', ...(index % 7 ? {} : { session_type: 'private-synthetic' }) } })))];
  let gateway: Awaited<ReturnType<typeof startGatewayHttp>> | undefined;
  try {
    for (const row of rows) await store.state.getWithInitialMetadata(row.key, row.metadata as ConfigObject);
    const root = fileURLToPath(new URL('../../../', import.meta.url)), child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./session-handles-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, NANOBOT_HOME: directory, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ names, cases, ownerRows: rows, root: join(directory, 'python') })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const expected = JSON.parse(output);
    const normalized = names.map(value => { try { return { name: normalizeSessionHandle(value) }; } catch (error) { assert.ok(error instanceof TypeError); return { error: error.message }; } }); assert.deepEqual(normalized, expected.normalized);
    for (const [index, sample] of cases.entries()) { const plan = allocateSessionHandles(sample.map(row => ({ key: row.key, createdAt: row.created_at, metadata: row.metadata as ConfigObject }))); assert.deepEqual({ names: Object.fromEntries(plan.names), updates: Object.fromEntries(plan.updates), handles: Object.fromEntries([...plan.names].map(([key, name]) => { const handle = sessionHandleForName(key, name); return [key, { id: handle.id, name: handle.name }]; })) }, expected.plans[index]); }
    const before = await store.state.snapshot(snapshot => snapshot.all('SELECT key,metadata,revision FROM sessions ORDER BY key')), driverWrite = store.repository.driver.write.bind(store.repository.driver); let writes = 0;
    store.repository.driver.write = operation => driverWrite(async transaction => { writes++; await operation(transaction); throw new Error('synthetic handle allocation rollback'); }); await assert.rejects(store.state.ensureSessionHandles(), /allocation rollback/); store.repository.driver.write = driverWrite; assert.deepEqual(await store.state.snapshot(snapshot => snapshot.all('SELECT key,metadata,revision FROM sessions ORDER BY key')), before);
    assert.deepEqual(Object.fromEntries(await store.state.ensureSessionHandles()), expected.owner.names); for (const row of rows) assert.deepEqual((await store.state.read(row.key))?.metadata, expected.owner.metadata[row.key]);
    const stable = await store.state.snapshot(snapshot => snapshot.all('SELECT key,metadata,revision,updated_at FROM sessions ORDER BY key')); store.repository.driver.write = operation => { writes++; return driverWrite(operation); }; writes = 0; await Promise.all([store.state.ensureSessionHandles(), store.state.ensureSessionHandles()]); assert.equal(writes, 0); store.repository.driver.write = driverWrite; assert.deepEqual(await store.state.snapshot(snapshot => snapshot.all('SELECT key,metadata,revision,updated_at FROM sessions ORDER BY key')), stable);
    const journal = await store.state.get('websocket:journal'); await store.state.checkpointView(journal, { phase: 'model_input' }); await store.state.acceptFollowup(journal.key, new InboundMessage({ channel: 'websocket', chatId: 'journal', senderId: 'synthetic', content: 'synthetic pending followup' })); const journals = await store.state.snapshot(async snapshot => ({ checkpoints: await snapshot.all('SELECT * FROM checkpoints'), inputs: await snapshot.all('SELECT * FROM pending_inputs') }));
    assert.equal(journals.checkpoints.length, 1); assert.equal(journals.inputs.length, 1);
    gateway = await startGatewayHttp({ secret: 'synthetic-handles', version: '0.4.2', reads: new GatewayReads(store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }) }); const rawBeforeUnauthorized = await store.state.readMetadata(journal.key); assert.equal((await fetch(gateway.url + '/api/sessions')).status, 401); assert.deepEqual(await store.state.readMetadata(journal.key), rawBeforeUnauthorized);
    const boot = await (await fetch(gateway.url + '/webui/bootstrap', { headers: { Authorization: 'Bearer synthetic-handles' } })).json(), headers = { Authorization: `Bearer ${boot.api_token}` }, listed = await (await fetch(gateway.url + '/api/sessions', { headers })).json(); assert.equal(listed.sessions.length, 4); assert.ok(listed.sessions.every((row: ConfigObject) => typeof (row.handle as ConfigObject)?.name === 'string' && /^handle_[a-f0-9]{32}$/.test(String((row.handle as ConfigObject).id)))); assert.equal(listed.sessions.find((row: ConfigObject) => row.key === 'websocket:a').handle.name, 'bime'); assert.equal(((await store.state.read(journal.key))?.metadata.runtime_checkpoint as ConfigObject)?.phase, 'model_input'); assert.deepEqual(await store.state.snapshot(async snapshot => ({ checkpoints: await snapshot.all('SELECT * FROM checkpoints'), inputs: await snapshot.all('SELECT * FROM pending_inputs') })), journals);
    await gateway.close(); gateway = undefined; await store.close(); const reopened = await open(); try { assert.equal((await reopened.state.ensureSessionHandles()).get('websocket:a'), 'bime'); assert.deepEqual((await new GatewayReads(reopened.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }).sessions()).sessions, listed.sessions); } finally { await reopened.close(); }
    t.diagnostic(`${names.length} Python normalization results; ${cases.length} complete allocation/public-handle plans; actual Python SQLite owner metadata compared; unauthorized/no-op reads write-free and recovery journals preserved`);
  } finally { await gateway?.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
