import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { DevelopmentModelRuntime } from '../src/gateway/development-model-runtime.ts';
import { GatewayStatusCommands } from '../src/gateway/status-command.ts';
import { newSession } from '../src/session/records.ts';
import { GatewayReadError } from '../src/gateway/reads.ts';

test('status facts match actual Python handler across captured/estimated context, usage, history and ten locales without model, network or writes', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-status-reference-')), path = join(directory, 'config.json'), root = fileURLToPath(new URL('../../../', import.meta.url)), binding = { providerBase: 'http://127.0.0.1:1/v1', apiKey: 'SYNTH_STATUS_PRIVATE' }, options = { home: directory, userHome: directory, env: {}, timezone: 'UTC' };
  let calls = 0;
  try {
    const config = await loadConfig(path, options); config.data.agents.defaults.workspace = directory; config.data.agents.defaults.model = 'synthetic-model'; config.data.agents.defaults.provider = 'openai'; config.data.agents.defaults.modelPreset = null; config.data.providers.openai.apiBase = binding.providerBase; config.data.providers.openai.apiKey = binding.apiKey; await saveConfig(config);
    const raw = await readFile(path, 'utf8'), stamp = await stat(path, { bigint: true }), configuration = new GatewayConfiguration(path, options), runtime = new DevelopmentModelRuntime(binding, { chatStream: async () => { calls++; throw new Error('status cannot execute a model'); } });
    const usage = { input_tokens: 333, output_tokens: 77, total_tokens: 410, reported_tokens: 410, estimated_tokens: 0, cache_read_tokens: 100, cache_write_tokens: null, context_tokens: 300, generation_ms: 0, measured_output_tokens: 0, ttft_ms: 0, timed_requests: 0, request_count: 1, source: 'reported' };
    type Case = { locale: string; messages: ConfigObject[]; metadata: ConfigObject; lastArchived: number; captured: readonly [number, number, boolean] | null; estimate: number | 'error'; active: number; provider: string; window: number; startedAt: number; now: number };
    const cases: Case[] = [];
    for (const locale of ['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'fr', 'es', 'pt-BR', 'vi', 'id']) for (const variant of [0, 1, 2, 3, 4, 5, 6]) {
      cases.push({ locale, messages: [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'old reply' }, { role: 'user', content: '/help', _command: true }, { role: 'assistant', content: 'help', _command: true }, { role: 'user', content: [{ type: 'text', text: 'new' }, { type: 'image_attachment', id: '0'.repeat(64) }] }, { role: 'assistant', content: null, tool_calls: [{ id: 'synthetic-tool', type: 'function', function: { name: 'unused', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'synthetic-tool', content: 'synthetic result' }, { role: 'assistant', content: 'answer' }], metadata: variant === 6 ? { _last_usage: { ...usage, input_tokens: true } } : variant === 0 ? {} : { _last_usage: usage }, lastArchived: variant % 2 ? 2 : 0, captured: variant === 1 ? [1234, 2000, false] : variant === 2 ? [10001, 10000, true] : variant === 3 ? [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER, false] : null, estimate: variant === 4 || variant === 0 ? 'error' : variant === 5 ? 0 : 123, active: variant % 3, provider: variant === 4 ? ' TaViLy ' : variant === 6 ? ' BRAVE ' : 'duckduckgo', window: 32768, startedAt: 1000, now: variant === 0 ? 0 : 3724999 });
    }
    const original = structuredClone(cases), actual = [];
    for (const item of cases) {
      const session = newSession('websocket:synthetic'); session.messages = structuredClone(item.messages); session.metadata = structuredClone(item.metadata); session.lastArchived = item.lastArchived;
      let estimates = 0, projected = 0;
      const commands = new GatewayStatusCommands({ configuration, runtime: { snapshot: (input, settings) => ({ ...runtime.snapshot(input, settings), contextWindowTokens: item.window }) }, state: { projectHistory: async (key, _operation) => { assert.equal(key, session.key); projected++; return item.captured as never; } }, version: '0.4.2', estimate: async (_session, history) => { estimates++; assert.ok(history.some(message => message.role === 'tool')); assert.ok(!history.some(message => message.content === '/help')); if (item.estimate === 'error') throw new Error('synthetic unavailable counter'); return item.estimate; }, startedAt: item.startedAt, now: () => item.now });
      await configuration.run(async current => { current.data.tools.web.search.provider = item.provider; await saveConfig(current); }); actual.push(await commands.prepare(session, item.active, item.locale)); assert.equal(projected, 1); assert.equal(estimates, item.captured ? 0 : 1);
    }
    await configuration.run(async current => { current.data.tools.web.search.provider = config.data.tools.web.search.provider; await saveConfig(current); });
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-status-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify(cases)); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const expected = JSON.parse(output); for (const [index, value] of actual.entries()) assert.deepEqual(value, expected[index], JSON.stringify(cases[index])); assert.deepEqual(cases, original); assert.equal(calls, 0); assert.doesNotMatch(JSON.stringify(actual), /SYNTH_STATUS_PRIVATE|config.json/); assert.equal(await readFile(path, 'utf8'), raw);
    const beforeRead = await stat(path, { bigint: true }); const session = newSession('websocket:synthetic'); const commands = new GatewayStatusCommands({ configuration, runtime, state: { projectHistory: async () => null as never }, version: '0.4.2', estimate: async () => 123 }); await commands.prepare(session, 0, 'en'); const afterRead = await stat(path, { bigint: true }); assert.equal(afterRead.ino, beforeRead.ino); assert.equal(afterRead.mtimeNs, beforeRead.mtimeNs); assert.ok(stamp.ino > 0n);
    let release!: () => void; const held = configuration.run(async () => { await new Promise<void>(resolve => { release = resolve; }); }); while (!release) await new Promise(resolve => setImmediate(resolve)); const pending = commands.prepare(session, 0, 'en'); session.metadata._nanobot_model_preset = 'missing'; session.messages.push({ role: 'user', content: 'after admission' }); release(); await held; assert.match((await pending).text, /Session: 0 messages/); t.diagnostic(`${cases.length} actual Python handler replies, ten locales, same captured owner counters; no tokenizer-parity or wire admission claim`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('unregistered status owner preserves abort, workspace rejection and private persistence boundaries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-status-boundaries-')), path = join(directory, 'config.json'), binding = { providerBase: 'http://127.0.0.1:1/v1', apiKey: 'SYNTH_STATUS_BOUNDARY' }, options = { home: directory, userHome: directory, env: {}, timezone: 'UTC' };
  try {
    const config = await loadConfig(path, options); config.data.agents.defaults.workspace = directory; config.data.agents.defaults.provider = 'openai'; config.data.agents.defaults.model = 'synthetic-model'; config.data.providers.openai.apiBase = binding.providerBase; config.data.providers.openai.apiKey = binding.apiKey; await saveConfig(config); const configuration = new GatewayConfiguration(path, options), runtime = new DevelopmentModelRuntime(binding, { chatStream: async () => { throw new Error('no model'); } }), session = newSession('websocket:private'); session.policy = { ...session.policy, persist: false }; let projections = 0;
    const base = { configuration, runtime, state: { projectHistory: async () => { projections++; throw new Error('private cannot read persistent history'); } }, version: '0.4.2' };
    const privateOwner = new GatewayStatusCommands({ ...base, estimate: async () => 99 }); assert.match((await privateOwner.prepare(session, 0)).text, /99/); assert.equal(projections, 0);
    const rejected = new GatewayStatusCommands({ ...base, estimate: async () => { throw new GatewayReadError(403, 'synthetic workspace rejected'); } }); await assert.rejects(rejected.prepare(session, 0), error => error instanceof GatewayReadError && error.status === 403);
    const controller = new AbortController(), aborted = new GatewayStatusCommands({ ...base, estimate: async () => { controller.abort(new Error('synthetic shutdown')); throw controller.signal.reason; } }); await assert.rejects(aborted.prepare(session, 0, 'en', controller.signal), /synthetic shutdown/);
    await configuration.run(async current => { current.data.tools.web.search.provider = 'tavily'; current.data.tools.web.search.apiKey = 'SYNTH_CONFIGURED_UNUSED'; await saveConfig(current); }); const bytes = await readFile(path, 'utf8'); const unavailable = await privateOwner.prepare(session, 0); assert.match(unavailable.text, /Usage reporting is not implemented by this gateway/); assert.doesNotMatch(unavailable.text, /SYNTH_CONFIGURED_UNUSED/); assert.equal(await readFile(path, 'utf8'), bytes);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
