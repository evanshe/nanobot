import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { object } from '../src/config/decoder.ts';
import { settingsModelsPayload } from '../src/gateway/settings-models.ts';
import { settingsCatalog } from '../src/gateway/settings-provider-metadata.ts';
test('read-only settings models match Python aliases, routing, presets, reasoning and masked request overrides', { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-settings-models-')), workspace = join(directory, 'workspace'), path = join(directory, 'config.json'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(workspace);
  const legacy = settingsCatalog.providers.find(spec => spec.accepts_legacy_custom_config)!;
  const fixtures: ConfigObject[] = [{}, { agents: { defaults: { provider: 'openai', model: 'gpt-5.4' } }, providers: { openai: { apiKey: 'SYNTH_PRIVATE_KEY_FULL', extraHeaders: { Authorization: 'SYNTH_PRIVATE_HEADER' }, extraBody: { public: 'yes', 'private-key': 'SYNTH_PRIVATE_BODY' } } } }, { agents: { defaults: { modelPreset: 'primary', fallbackModels: ['backup'] } }, providers: { 'synthetic-extra': { apiBase: 'http://127.0.0.1:10', apiKey: 'SYNTH_PRIVATE_KEY_FULL', displayName: '自定义🙂', api: { supportedApis: ['responses'], preferredApi: 'responses' } } }, modelPresets: { primary: { model: 'synthetic-model', provider: 'SYNTHETIC-EXTRA', api: { supportedApis: ['responses'] }, extraBody: { Authorization: 'SYNTH_PRIVATE_PRESET', public: 1 } }, backup: { model: 'gpt-5.4', provider: 'openai', supportsImages: false } } }, { agents: { defaults: { provider: 'openai-codex', model: 'openai-codex/gpt-6.1-sol' } }, providers: { openaiCodex: { extraBody: { service_tier: 'priority' } } } }, { agents: { defaults: { provider: 'auto', model: 'openrouter/nvidia/nemotron-fixture' } }, providers: { openrouter: { apiKey: 'SYNTH_PRIVATE_KEY_FULL' }, vllm: { apiBase: 'http://127.0.0.1:8000/v1' } } }, { agents: { defaults: { provider: 'auto', model: 'nemotron-fixture', fallbackModels: [{ model: 'synthetic-image', provider: 'custom', supportsImages: true }] } }, providers: { vllm: { apiBase: 'http://127.0.0.1:8000/v1' } } }, { agents: { defaults: { provider: legacy.name, model: 'legacy-fixture' } }, providers: { [legacy.config_key]: { apiBase: 'http://127.0.0.1:14', displayName: 'Legacy fixture' } } }];
  fixtures.push({ agents: { defaults: { modelPreset: 'codex' } }, providers: { openaiCodex: { extraBody: { service_tier: 'priority' } } }, modelPresets: { codex: { model: 'gpt-6.1-sol', provider: 'openai_codex', extraBody: { public: 1 } } } });
  for (const name of ['foo2BAR', 'ß-fixture', 'ΟΣ', 'İSTANBUL', 'ǳ_provider']) fixtures.push({ agents: { defaults: { provider: name, model: 'synthetic-model' } }, providers: { [name]: { apiBase: 'http://127.0.0.1:15' } } });
  try {
    for (const fixture of fixtures) {
      const defaults = object(fixture.agents) && object(fixture.agents.defaults) ? fixture.agents.defaults : {}, raw = JSON.stringify({ ...fixture, agents: { defaults: { workspace, timezone: 'UTC', ...defaults } } }); await writeFile(path, raw);
      const config = await loadConfig(path, { home: directory, userHome: directory, env: {}, timezone: 'UTC' }), actual = settingsModelsPayload(config);
      const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-models-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', PYTHONPATH: root, HOME: directory } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ path })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const expected = JSON.parse(output), actualRows = actual.providers as ConfigObject[], expectedRows = expected.providers; assert.equal(actualRows.length, expectedRows.length); for (let index = 0; index < actualRows.length; index++) assert.deepEqual(actualRows[index], expectedRows[index], String(actualRows[index].name)); const { providers: _actualProviders, ...actualRest } = actual, { providers: _expectedProviders, ...expectedRest } = expected; assert.deepEqual(actualRest, expectedRest);
      assert.doesNotMatch(JSON.stringify(actual), /SYNTH_PRIVATE_/); assert.equal(await readFile(path, 'utf8'), raw);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
