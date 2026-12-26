import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GatewayReads, HistoryFact, openSessionStore } from '@nanobot/runtime';
import type { ConfigObject } from '../src/config/decoder.ts';
test('canonical identity and unique legacy matching recover missing inputs and imported provenance without persisting display edits', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-history-backfill-')), workspace = join(directory, 'workspace'); await mkdir(workspace);
  const store = await openSessionStore({ workspace, sessionsRoot: join(directory, 'state') }), reads = new GatewayReads(store.state, { defaultWorkspace: workspace, defaultRestrictToWorkspace: true }), root = fileURLToPath(new URL('../../../', import.meta.url));
  async function compare(key: string, query: Record<string, string> = {}) {
    const actual = await reads.thread(key, new URLSearchParams({ include_model_requests: '1', ...query })); delete actual.workspace_scope;
    const child = spawnSync(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-read-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root }, encoding: 'utf8', input: JSON.stringify({ database: join(store.location.sessionsDirectory, 'sessions.sqlite3'), key, ...query }), maxBuffer: 16 * 1024 * 1024 }); assert.equal(child.status, 0, child.stderr); assert.deepEqual(actual, JSON.parse(child.stdout)); return actual;
  }
  try {
    for (const mode of ['identity', 'legacy', 'ambiguous', 'incomplete', 'unmatched', 'fragment-incomplete'] as const) {
      const key = 'websocket:' + mode, session = await store.state.get(key);
      const user = { role: 'user', content: 'canonical prompt\n\nSECRET_RUNTIME', _runtime_context: { version: 1, suffix: 'SECRET_RUNTIME' }, input_id: 'user:original', webui_turn_id: 'turn:original', timestamp: '2026-01-01T00:00:00', cli_apps: [{ name: 'synthetic-cli' }, null], mcp_presets: [{ name: 'synthetic-mcp' }], session_message: { message_id: 'import:1', session: { id: 'handle_' + 'a'.repeat(32), name: ' source ' } } };
      session.messages.push(user, { role: 'assistant', content: 'canonical answer' }, { role: 'user', content: 'HIDDEN', _hidden_history: true });
      if (mode === 'ambiguous') session.messages.push({ role: 'user', content: 'another prompt' }, { role: 'assistant', content: 'canonical answer' });
      await store.state.prepareInput(session);
      const facts: HistoryFact[] = [];
      if (['incomplete', 'unmatched', 'fragment-incomplete'].includes(mode)) facts.push(new HistoryFact('input', { text: mode === 'unmatched' ? 'unknown prompt' : 'canonical prompt', input_id: 'user:original', cli_apps: [{ name: 'synthetic-cli' }], mcp_presets: [{ name: 'synthetic-mcp' }], session_message: { message_id: 'import:1', session: { id: 'handle_' + 'a'.repeat(32), name: 'source' } } }, { turnId: 'turn:original', phase: 'user', createdAtMs: 1000 }));
      if (mode === 'fragment-incomplete') facts.push(...Array.from({ length: 4005 }, () => new HistoryFact('progress', { text: 'progress' })));
      facts.push(new HistoryFact('answer', { text: ['incomplete', 'unmatched', 'fragment-incomplete'].includes(mode) ? 'truncated answer' : 'canonical answer', ...(mode === 'identity' ? { response_input_ids: ['user:original'] } : {}) }, { turnId: 'turn:original', phase: 'answer', createdAtMs: 2000 }));
      facts.push(new HistoryFact('completion', { outcome: 'completed', ...(['incomplete', 'unmatched', 'fragment-incomplete'].includes(mode) ? { transcript_incomplete: true } : {}) }, { turnId: 'turn:original', phase: 'complete', createdAtMs: 3000 }));
      await store.state.appendHistory(key, facts, session.generation);
      const before = await store.state.snapshot(snapshot => snapshot.all('SELECT record FROM history_entries WHERE session_key=? ORDER BY turn_ordinal,position', [key]));
      const payload = await compare(key), events = payload.events as ConfigObject[];
      if (mode === 'ambiguous') assert.equal(events.some(event => event.event === 'user_message'), false);
      if (mode === 'identity' || mode === 'legacy') { assert.equal(events[0].event, 'user_message'); assert.equal(events[0].text, 'canonical prompt'); assert.ok(events[0].provenance); }
      if (mode === 'incomplete') { assert.equal(events[1].text, 'canonical answer'); assert.equal(payload.has_pending_tool_calls, false); }
      if (mode === 'fragment-incomplete') { assert.equal((payload.page as ConfigObject).recovered_answers, true); await compare(key, { before: String((payload.page as ConfigObject).before_cursor) }); }
      if (mode === 'unmatched') assert.equal(payload.has_pending_tool_calls, true);
      assert.deepEqual(await store.state.snapshot(snapshot => snapshot.all('SELECT record FROM history_entries WHERE session_key=? ORDER BY turn_ordinal,position', [key])), before);
    }
    for (const alreadyRepresented of [false, true]) {
      const key = 'websocket:multiple' + Number(alreadyRepresented), session = await store.state.get(key);
      session.messages.push({ role: 'user', content: 'first input', input_id: 'input:first' }, { role: 'assistant', content: 'first answer' }, { role: 'user', content: 'second input', input_id: 'input:second' }, { role: 'assistant', content: 'second answer' }); await store.state.prepareInput(session);
      await store.state.appendHistory(key, [...(alreadyRepresented ? [new HistoryFact('input', { text: 'second input', input_id: 'input:second' })] : []), new HistoryFact('answer', { text: 'combined answer', response_input_ids: ['input:first', 'input:second'] }), new HistoryFact('completion')], session.generation);
      const payload = await compare(key); assert.deepEqual((payload.events as ConfigObject[]).filter(event => event.event === 'user_message').map(event => event.input_id), ['input:first', 'input:second']);
    }
    const legacyKey = 'websocket:noidentity', legacy = await store.state.get(legacyKey); legacy.messages.push({ role: 'user', content: 'legacy public prompt' }, { role: 'assistant', content: 'legacy answer' }); await store.state.prepareInput(legacy); await store.state.appendHistory(legacyKey, [new HistoryFact('answer', { text: 'legacy answer' }), new HistoryFact('completion')], legacy.generation); await compare(legacyKey);
    const duplicateKey = 'websocket:duplicateanswers', duplicate = await store.state.get(duplicateKey); duplicate.messages.push({ role: 'user', content: 'duplicate prompt' }, { role: 'assistant', content: 'same committed answer' }, { role: 'assistant', content: 'same committed answer' }); await store.state.prepareInput(duplicate); await store.state.appendHistory(duplicateKey, [new HistoryFact('input', { text: 'duplicate prompt' }), new HistoryFact('answer', { text: 'partial' }), new HistoryFact('completion', { transcript_incomplete: true })], duplicate.generation); const duplicates = await compare(duplicateKey); assert.equal(new Set((duplicates.events as ConfigObject[]).filter(event => event.event === 'message').map(event => event.projection_id)).size, 2);
    const fragmentedKey = 'websocket:fragmented', fragmented = await store.state.get(fragmentedKey);
    fragmented.messages.push({ role: 'user', content: 'fragment prompt', input_id: 'fragment:input' }, { role: 'assistant', content: 'fragment answer' }); await store.state.prepareInput(fragmented);
    await store.state.appendHistory(fragmentedKey, [...Array.from({ length: 4005 }, (_, index) => new HistoryFact('progress', { text: 'progress ' + index })), new HistoryFact('answer', { text: 'fragment answer', response_input_ids: ['fragment:input'] }), new HistoryFact('completion')], fragmented.generation);
    const fragment = await compare(fragmentedKey); assert.equal((fragment.events as ConfigObject[]).filter(event => event.event === 'user_message').length, 1);
    const prior = await compare(fragmentedKey, { before: String((fragment.page as ConfigObject).before_cursor) }); assert.equal((prior.events as ConfigObject[]).some(event => event.event === 'user_message'), false);
    const traceKey = 'websocket:importtrace', trace = await store.state.getWithInitialMetadata(traceKey, {});
    await store.state.appendHistory(traceKey, [new HistoryFact('input', { text: 'imported trace', input_id: 'trace:input', cli_apps: [{ name: 'synthetic' }, 2], session_message: { message_id: 'from:message', session: { id: 'handle_' + 'b'.repeat(32), name: 'source' } } }), new HistoryFact('tool_activity', { text: 'synthetic_call(' + '文'.repeat(20000) + ')', source: { kind: 'cron', label: ' Synthetic source ' }, tool_events: [{ phase: 'start', name: 'synthetic_call', call_id: 'synthetic:1', arguments: '{}' }] }, { turnId: 'trace:turn', phase: 'activity', sequence: 2 }), new HistoryFact('model_request', { request_id: 'trace:request', run_id: 'trace:run', sequence: 1, phase: 'completed' }), new HistoryFact('progress', { text: 'finished', source: { kind: 'unknown' } }, { turnId: 'trace:turn', phase: 'activity', sequence: 4 }), new HistoryFact('answer', { text: 'imported answer', source: { kind: 'local_trigger', label: 'Imported' } }), new HistoryFact('completion', { usage: { prompt_tokens: 7, bad: true, negative: -1 }, round_usages: [{ total_tokens: 8 }, { bad: true }, false], failure_attempts: true })], trace.generation);
    const tracePayload = await compare(traceKey), traceEvent = (tracePayload.events as ConfigObject[]).find(event => event.trace_detail)!; const ref = String((traceEvent.trace_detail as ConfigObject).ref);
    const detail = await reads.traceDetail(traceKey, new URLSearchParams({ ref }));
    const child = spawnSync(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-read-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root }, encoding: 'utf8', input: JSON.stringify({ database: join(store.location.sessionsDirectory, 'sessions.sqlite3'), key: traceKey, trace_ref: ref }) }); assert.equal(child.status, 0, child.stderr); assert.deepEqual(detail, JSON.parse(child.stdout));

  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});
