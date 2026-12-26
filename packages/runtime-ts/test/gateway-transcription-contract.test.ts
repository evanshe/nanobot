import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Configuration } from '@nanobot/runtime';
import type { ConfigData, Json } from '@nanobot/runtime';
import { decode } from '../src/config/decoder.ts';
const decodeConfig = (raw: Json) => new Configuration(decode(raw) as ConfigData, '/synthetic/config.json', '/synthetic', {});
import type { ConfigObject } from '@nanobot/runtime';
import { decodeTranscriptionAudio, effectiveTranscription, TranscriptionIngressError } from '../src/audio/transcription.ts';
import { updateTranscriptionSettings } from '../src/gateway/settings-transcription.ts';
import { settingsCapabilitiesPayload } from '../src/gateway/settings-capabilities.ts';
import { GatewayReadError } from '../src/gateway/reads.ts';
import contract from '../src/audio/transcription-contract.json' with { type: 'json' };
const root = fileURLToPath(new URL('../../../', import.meta.url));
function reference(args: ConfigObject) { const child = spawnSync(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-transcription-reference.py', import.meta.url))], { cwd: root, env: { PATH: '/usr/bin:/bin', HOME: '/tmp', PYTHONPATH: root }, input: JSON.stringify(args), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }); assert.equal(child.status, 0, child.stderr); return JSON.parse(child.stdout); }
const base: ConfigObject = { providers: { openai: { apiKey: 'SYNTH_AUDIO_KEY', apiBase: 'http://127.0.0.1:1/v1' } }, transcription: { enabled: true, provider: 'openai', maxUploadMb: 1, maxDurationSec: 1 } };
test('transcription prospective settings and capability projection match Python aliases, validation and no-op state', () => {
  const cases: ConfigObject[] = [{}, { enabled: false }, { enabled: 'YES', provider: 'silicon', model: '  ', language: ' EN ', max_duration_sec: '٦_٠٠', max_upload_mb: 100 }, { provider: 'MiMo', model: 'synthetic', language: 'zho', maxDurationSec: 1, maxUploadMb: 1 }, { model: null, language: null }, { max_duration_sec: 0 }, { max_upload_mb: 101 }, { max_upload_mb: 'x' }, { language: 'english' }, { enabled: 'on' }, { provider: 'unknown' }, { model: '😀'.repeat(201) }, ...contract.providers.map(item => ({ provider: item.name }))];
  const expected = reference({ mode: 'settings', config: base, cases }), actual = cases.map(values => { const current = decodeConfig(base); try { const { next, changed } = updateTranscriptionSettings(current, values); return { changed, config: next.data.transcription, payload: settingsCapabilitiesPayload(next).transcription }; } catch (error) { assert.ok(error instanceof GatewayReadError); return { error: error.message }; } }); assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
});
test('transcription audio validation matches Python MIME/size/duration/base64 precedence with no retained file', () => {
  const bytes = Buffer.from('synthetic audio bytes'), cases: ConfigObject[] = Object.keys(contract.mimes).map(mime => ({ data_url: `data:${mime};base64,${bytes.toString('base64')}`, duration_ms: 2000 }));
  cases.push(...[undefined, '', 'data:video/mp4;base64,YQ==', 'data:audio/wav;BASE64,YQ==', 'data:audio/wav;base64,?', 'data:audio/wav;base64,', 'data:audio/wav;base64,YQ', 'data:audio/wav;base64,YQ===', 'data:audio/wav;base64,YWJj====', 'data:audio/wav;base64,YQ==junk', 'data:audio/wav;base64,AB=='].map((data): ConfigObject => data === undefined ? {} : { data_url: data }));
  cases.push({ data_url: 'data:audio/wav;base64,YQ==', duration_ms: 2001 }, { data_url: 'data:audio/wav;codecs=pcm;base64,YQ==', duration_ms: 'ignored' }, { data_url: 'data:audio/wav;base64,' + Buffer.alloc(1024 * 1024 + 1, 1).toString('base64') }, { data_url: 'bad', config: { ...base, transcription: { enabled: false } } }, { data_url: 'bad', config: { transcription: { enabled: true } } });
  const expected = reference({ mode: 'decode', config: base, cases }), actual = cases.map(value => { try { const audio = decodeTranscriptionAudio(value.data_url, effectiveTranscription(decodeConfig(value.config ?? base)), value.duration_ms); return { text: 'synthetic audio reference text', extension: audio.filename.slice(12), bytes: audio.bytes.toString('base64') }; } catch (error) { assert.ok(error instanceof TranscriptionIngressError); return { error: error.detail, ...error.extra }; } }); assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
});
