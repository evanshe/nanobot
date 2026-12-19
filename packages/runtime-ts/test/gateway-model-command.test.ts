import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { DevelopmentModelRuntime } from '../src/gateway/development-model-runtime.ts';
import { GatewayModelCommands } from '../src/gateway/model-command.ts';
import { GatewayReadError } from '../src/gateway/reads.ts';
test('model command preparation matches actual Python handlers, ten locales and session selection writes without executing or changing config', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-model-command-')), path = join(directory, 'config.json'), root = fileURLToPath(new URL('../../../', import.meta.url)), environment = { LC_ALL: 'zh_CN.UTF-8', SYNTH_PRIVATE_ENV: 'SYNTH_COMMAND_PRIVATE' }, options = { home: directory, userHome: directory, env: environment, timezone: 'UTC' }, binding = { providerBase: 'http://127.0.0.1:1/v1', apiKey: 'SYNTH_COMMAND_PRIVATE' };
  let calls = 0;
  try {
    const config = await loadConfig(path, options); config.data.agents.defaults.workspace = directory; config.data.agents.defaults.model = 'synthetic-legacy'; config.data.agents.defaults.provider = 'openai'; config.data.agents.defaults.modelPreset = 'Fast'; config.data.agents.defaults.fallbackModels = ['Slow']; config.data.providers.openai.apiBase = binding.providerBase; config.data.providers.openai.apiKey = binding.apiKey;
    for (const [name, model, tokens, window] of [['Fast', 'synthetic-fast', 100, 32768], ['Slow', 'synthetic-slow', 77, 16384], ['Straße', 'synthetic-unicode', 88, 20000], ['Σ', 'synthetic-greek', 99, 24000], ['Outside', 'synthetic-outside', 99, 24000]] as const) config.data.modelPresets[name] = { model, provider: name === 'Outside' ? 'anthropic' : 'openai', maxTokens: tokens, temperature: 0.25, contextWindowTokens: window, supportsImages: true, reasoningEffort: null, api: null, codexFastMode: null, extraHeaders: null, extraBody: null, extraQuery: null };
    await saveConfig(config); const raw = await readFile(path, 'utf8'), stamp = await stat(path, { bigint: true }), configuration = new GatewayConfiguration(path, options), runtime = new DevelopmentModelRuntime(binding, { chatStream: async () => { calls++; throw new Error('commands cannot execute a model'); } }), commands = new GatewayModelCommands(configuration, runtime);
    const cases: { metadata: ConfigObject; args: string; locale: string }[] = [], behaviors: { metadata: ConfigObject; args: string }[] = [{ metadata: {}, args: '' }, { metadata: { _nanobot_model_preset: 'Slow', _nanobot_model_options: { reasoning_effort: 'low' } }, args: 'Fast' }, { metadata: { _nanobot_model_preset: 'missing' }, args: '' }, { metadata: { _nanobot_model_options: null }, args: '' }];
    for (const locale of ['en', 'zh-CN', 'zh-TW', 'fr', 'ja', 'ko', 'es', 'pt-BR', 'vi', 'id']) for (const behavior of behaviors) cases.push({ ...structuredClone(behavior), locale });
    for (const args of ['default', ' slow ', 'sLoW', 'STRASSE', 'ς', 'missing', 'default --model']) cases.push({ metadata: {}, args, locale: 'en' });
    for (const [metadata, args, locale] of [[{ _nanobot_session_preset: null }, 'default', 'en'], [{ _nanobot_session_preset: { base_preset: null, overrides: { reasoning_effort: 'low' } }, _nanobot_model_preset: 'Slow' }, '', 'en'], [{ _nanobot_model_preset: 'slow' }, '', 'en'], [{ _nanobot_model_preset: null }, '', 'en'], [{ _nanobot_model_options: { unknown: true } }, '', 'en'], [{ _nanobot_model_options: { reasoning_effort: ' bad ' } }, '', 'en'], [{}, 'Fast', 'zz'], [{}, 'Slow', 'zh-Hant-HK'], [{}, '', 'pt_PT.UTF-8'], [{}, '', '']] as [ConfigObject, string, string][]) cases.push({ metadata, args, locale });
    const original = structuredClone(cases), actual = []; for (const item of cases) actual.push(await commands.prepare(item.metadata, item.args, item.locale)); assert.deepEqual(cases, original);
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-model-command-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ path, root: join(directory, 'python'), environment, cases })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const expected: unknown = JSON.parse(output); assert.ok(Array.isArray(expected)); assert.equal(actual.length, expected.length); for (const [index, value] of actual.entries()) assert.deepEqual(value, expected[index], JSON.stringify(cases[index]));
    await assert.rejects(commands.prepare({}, 'Outside', 'en'), error => error instanceof GatewayReadError && error.status === 501); assert.equal(calls, 0); assert.doesNotMatch(JSON.stringify(actual), /SYNTH_COMMAND_PRIVATE|config.json/); assert.equal(await readFile(path, 'utf8'), raw); const after = await stat(path, { bigint: true }); assert.equal(after.ino, stamp.ino); assert.equal(after.mtimeNs, stamp.mtimeNs);
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }), held = configuration.run(async () => { await gate; }), metadata: ConfigObject = { _nanobot_model_preset: 'Slow' }, pending = commands.prepare(metadata, '', 'en'); metadata._nanobot_model_preset = 'Fast'; release(); await held; assert.match((await pending).text, /synthetic-slow/); assert.equal(calls, 0); t.diagnostic(`${cases.length} actual Python complete /model replies and selection writes compared; ten existing locales; TS config inode/mtime unchanged and model requests zero`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
