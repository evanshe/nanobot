import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { GatewayReads, HistoryFact, openSessionStore } from '@nanobot/runtime';
import type { ConfigObject } from '../src/config/decoder.ts';
test('fragmented history pages match Python in both directions with stable identities and user offsets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-history-paging-')), workspace = join(directory, 'workspace'); await mkdir(workspace);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'state') }), key = 'websocket:paging', session = await store.state.getWithInitialMetadata(key, {}), reads = new GatewayReads(store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true });
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  async function expected(query: object) {
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-read-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root } });
    let output = '', errors = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; });
    child.stdin.end(JSON.stringify({ database: join(store.location.sessionsDirectory, 'sessions.sqlite3'), key, ...query })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); return JSON.parse(output);
  }
  try {
    const facts = [new HistoryFact('input', { text: 'synthetic', input_id: 'input:0' })];
    for (let index = 0; index < 4005; index++) facts.push(new HistoryFact('progress', { text: 'synthetic progress ' + index }, { turnId: 'turn:0', sequence: index + 1 }));
    facts.push(new HistoryFact('completion', { outcome: 'completed' }, { turnId: 'turn:0' }));
    await store.state.appendHistory(key, facts, session.generation);
    let before: string | undefined; const reverse: ConfigObject[][] = [];
    for (let index = 0; index < 2; index++) {
      const query = new URLSearchParams({ include_model_requests: '1', ...(before ? { before } : {}) }), actual = await reads.thread(key, query); delete actual.workspace_scope;
      assert.deepEqual(actual, await expected(before ? { before } : {})); reverse.unshift(actual.events as ConfigObject[]); before = (actual.page as ConfigObject).before_cursor as string;
    }
    assert.equal(before, null); assert.equal(reverse.flat().length, facts.length); assert.equal(new Set(reverse.flat().map(event => event.projection_id)).size, facts.length);
    const origin = Buffer.from(JSON.stringify({ before_turn: 0 })).toString('base64url'); let after: string | null = origin; const forward: ConfigObject[] = [];
    while (after) {
      const actual = await reads.thread(key, new URLSearchParams({ after, include_model_requests: '1' })); delete actual.workspace_scope;
      assert.deepEqual(actual, await expected({ after })); forward.push(...actual.events as ConfigObject[]); after = (actual.page as ConfigObject).after_cursor as string | null;
    }
    assert.deepEqual(forward, reverse.flat());
    // A complete neighboring turn never turns a source-budget cap into an error.
    await store.state.appendHistory(key, [new HistoryFact('input', { text: 'later', input_id: 'input:1' }), new HistoryFact('answer', { text: 'later answer' }), new HistoryFact('completion')], session.generation);
    const latest = await reads.thread(key, new URLSearchParams({ limit: '1000', include_model_requests: '1' })); delete latest.workspace_scope;
    assert.deepEqual(latest, await expected({ limit: 1000 })); assert.equal((latest.events as ConfigObject[]).length, 3);
    const largeKey = 'websocket:bytes', large = await store.state.getWithInitialMetadata(largeKey, {});
    await store.state.appendHistory(largeKey, [new HistoryFact('input', { text: 'large', input_id: 'large:0' }), ...Array.from({ length: 4 }, (_, index) => new HistoryFact('answer', { text: String(index).repeat(6 * 1024 * 1024) })), new HistoryFact('completion')], large.generation);
    const largePage = await reads.thread(largeKey, new URLSearchParams());
    assert.deepEqual((largePage.page as ConfigObject).record_range, { turn: 0, start: 2, end: 6 });
    const olderLarge = await reads.thread(largeKey, new URLSearchParams({ before: String((largePage.page as ConfigObject).before_cursor) }));
    assert.deepEqual((olderLarge.page as ConfigObject).record_range, { turn: 0, start: 0, end: 2 });
    assert.equal((olderLarge.page as ConfigObject).has_more_before, false);

  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});
