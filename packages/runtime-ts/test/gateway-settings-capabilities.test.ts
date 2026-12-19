import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '@nanobot/runtime';
import { settingsCapabilitiesPayload } from '../src/gateway/settings-capabilities.ts';
import { redactSettingsRequest } from '../src/gateway/settings-provider-metadata.ts';
import type { ConfigObject } from '@nanobot/runtime';
test('internal settings capability metadata matches Python with explicit environment and recursive secret redaction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-settings-capabilities-')), workspace = join(directory, 'workspace'), path = join(directory, 'config.json'), root = fileURLToPath(new URL('../../../', import.meta.url)); await mkdir(workspace);
  const fixtures: ConfigObject[] = [{}, { providers: { openai: { apiKey: 'synthetic-openai-secret-long' }, gemini: { apiKey: 'short' }, 'synthetic-extra': { displayName: 'Fixture Extra', apiBase: 'http://127.0.0.1:10', apiKey: 'synthetic-extra-secret-long' }, xiaomiMimo: { apiKey: '${VOICE_KEY}' } }, tools: { web: { enable: false, search: { provider: 'tavily', apiKey: 'synthetic-search-secret-long' } }, imageGeneration: { enabled: false, provider: 'synthetic-extra', extraHeaders: { Authorization: 'SYNTH_PRIVATE_HEADER', Public: 'visible' }, extraBody: { nested: [{ 'api-token': 'SYNTH_PRIVATE_BODY', visible: 'yes' }], auth: false, token: '', signature: null } } }, transcription: { enabled: false, provider: 'mimo' }, channels: { transcriptionLanguage: 'fr' } }, { providers: { custom: { apiBase: 'http://127.0.0.1:9' }, siliconflow: { apiKey: '${MISSING_KEY}' } }, tools: { web: { enable: false, search: { provider: 'unknown' } }, imageGeneration: { enabled: false, provider: 'custom' } }, channels: { transcriptionProvider: 'silicon', transcriptionLanguage: 'en' }, transcription: { enabled: false, provider: null, model: null } }];
  try {
    for (const fixture of fixtures) {
      const environment = { VOICE_KEY: 'SYNTH_PRIVATE_ENV', SILICONFLOW_API_KEY: 'SYNTH_PRIVATE_FALLBACK', LANGFUSE_SECRET_KEY: 'SYNTH_PRIVATE_OBSERVABILITY', LANGFUSE_PUBLIC_KEY: 'synthetic-public', LANGFUSE_BASE_URL: 'http://127.0.0.1:11' }, raw = JSON.stringify({ ...fixture, agents: { defaults: { workspace, timezone: 'UTC' } } }); await writeFile(path, raw);
      const config = await loadConfig(path, { home: directory, userHome: directory, env: environment, timezone: 'UTC' }), actual = settingsCapabilitiesPayload(config, { environment }); assert.equal((settingsCapabilitiesPayload(config).observability as ConfigObject).configured, false);
      const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-settings-capabilities-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', PYTHONPATH: root, HOME: directory } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ path, environment })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); assert.deepEqual(actual, JSON.parse(output)); assert.doesNotMatch(JSON.stringify(actual), /SYNTH_PRIVATE_|synthetic-openai-secret-long|synthetic-extra-secret-long|synthetic-search-secret-long/); assert.equal(await readFile(path, 'utf8'), raw);
    }
    assert.deepEqual(redactSettingsRequest({ Authorization: { nested: 'private' }, public: ['visible'], 'X-API-Key': 0, signature: [], token: '', credential: null }), { Authorization: '••••••••', public: ['visible'], 'X-API-Key': '••••••••', signature: '••••••••', token: '', credential: null });
    let nested: ConfigObject = {}; for (let index = 0; index < 66; index++) nested = { nested }; assert.throws(() => redactSettingsRequest(nested), /nesting is too deep/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
