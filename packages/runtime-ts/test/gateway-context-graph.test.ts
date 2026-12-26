import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { GatewayReads, HistoryFact, openSessionStore } from '@nanobot/runtime';
import { join } from 'node:path';
import { inlineContextGraph, contextSnapshot } from '../src/gateway/context-graph.ts';
import type { Json } from '../src/config/decoder.ts';
const node = (tokens: number, name = '文档', state = 'loaded') => ({ path: '文档.md', name, tokens, state });
const graph = { nodes: [node(4)], edges: [{ source: '文档.md', target: '文档.md' }] };
function encoded(columns: Json, logical = Buffer.byteLength(JSON.stringify(graph))) { const raw = Buffer.from(JSON.stringify(columns)); return `graph-columns-v1:${logical}:${raw.length}:${deflateSync(raw).toString('base64')}`; }
test('Python encoded and shared graph parts and compaction snapshots retain current graph values', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const input = { graph, parts: { kind: 'context_graph_parts', stage: graph, system: { nodes: [node(8, 'system')], edges: [] }, reads: { nodes: [node(3, 'read')], edges: [] } } };
  const result = spawnSync(join(root, '.venv/bin/python'), ['-c', 'import json,sys; from nanobot.session.history_graph import encode_graph_fields,expand_graph_fields; v=json.load(sys.stdin); c={"context_graph":v["parts"],"context_snapshot":{"graph":v["graph"],"estimated_tokens":19,"context_window_tokens":4096}}; e=encode_graph_fields(c); print(json.dumps({"encoded":e,"expected":expand_graph_fields(e)}))'], { input: JSON.stringify(input), encoding: 'utf8', cwd: root, env: { ...process.env, PYTHONPATH: root } });
  assert.equal(result.status, 0, result.stderr); const { encoded: stored, expected } = JSON.parse(result.stdout);
  assert.deepEqual(inlineContextGraph(stored.context_graph), expected.context_graph); assert.equal(expected.context_graph.nodes[0].tokens, 11); assert.equal(expected.context_graph.nodes[0].name, 'read');
  assert.deepEqual(contextSnapshot(stored.context_snapshot), expected.context_snapshot);
  assert.deepEqual(inlineContextGraph(stored.context_snapshot.graph), graph);
  assert.deepEqual(inlineContextGraph(input.parts), expected.context_graph);
});
test('persisted compressed graphs reject forged sizes, trailing streams and invalid references without losing other history', () => {
  const columns = [[['文档.md', '文档', 4, 'loaded']], [0, 0]];
  const good = encoded(columns); assert.deepEqual(inlineContextGraph(good), graph);
  for (const invalid of [encoded(columns, 1), good.replace(/:(\d+):/, ':99999999:'), good + 'junk', encoded([[['文档.md', '文档', 4, 'loaded']], [0, 2]]), encoded([[['文档.md', '文档', true, 'loaded']], []]), 'graph-columns-v1:1:1:AAAA', { kind: 'context_graph_parts', stage: graph, system: graph, reads: {} }]) assert.equal(inlineContextGraph(invalid), null);
  const compressed = Buffer.from(good.split(':')[3], 'base64'); assert.equal(inlineContextGraph(good.slice(0, good.lastIndexOf(':') + 1) + Buffer.concat([compressed, compressed]).toString('base64')), null);
  for (const value of [{ graph, estimated_tokens: -1, context_window_tokens: 100 }, { graph, estimated_tokens: 1, context_window_tokens: 0 }, { graph: {}, estimated_tokens: 1, context_window_tokens: 1 }]) assert.equal(contextSnapshot(value), null);
});

test('actual SQLite thread projection decodes snapshots and shared graphs and omits invalid optional graphs like Python', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-encoded-graphs-')), workspace = join(directory, 'workspace'); await mkdir(workspace);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'state') }), key = 'websocket:graphs', session = await store.state.getWithInitialMetadata(key, {}), reads = new GatewayReads(store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true });
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  try {
    const compressed = encoded([[['文档.md', '文档', 4, 'loaded']], [0, 0]]);
    await store.state.appendHistory(key, [new HistoryFact('input', { text: 'graphs', input_id: 'graph:input' }), new HistoryFact('model_request', { request_id: 'request:1', run_id: 'run:1', sequence: 1, phase: 'started', context_graph: { kind: 'context_graph_parts', stage: compressed, system: graph, reads: graph } }), new HistoryFact('compaction', { compaction_id: 'compact:1', phase: 'succeeded', reason: 'manual', context_snapshot: { graph: compressed, estimated_tokens: 24, context_window_tokens: 4096 } }), new HistoryFact('model_request', { request_id: 'request:2', run_id: 'run:1', sequence: 2, phase: 'completed', context_graph: 'graph-columns-v1:0:0:AAAA' }), new HistoryFact('completion')], session.generation);
    const actual = await reads.thread(key, new URLSearchParams({ include_model_requests: '1', context_graph_encoding: 'references-v1' })); delete actual.workspace_scope;
    const child = spawnSync(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-read-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root }, encoding: 'utf8', input: JSON.stringify({ database: join(store.location.sessionsDirectory, 'sessions.sqlite3'), key }) });
    assert.equal(child.status, 0, child.stderr); assert.deepEqual(actual, JSON.parse(child.stdout));
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});
