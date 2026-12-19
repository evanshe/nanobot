import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeModelFrame, turnModelFrame } from '../src/gateway/model-events.ts';
import type { AgentEvent } from '../src/bus/index.ts';
test('live turn/default-model frames match the actual Python outbound projection without display envelopes', { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-model-events-')), root = fileURLToPath(new URL('../../../', import.meta.url));
  const events: Extract<AgentEvent, { kind: 'turn_model_updated' }>[] = [
    { kind: 'turn_model_updated', model: 'synthetic', contextWindowTokens: 10000 },
    { kind: 'turn_model_updated', model: '  synthetic selected  ', modelPreset: ' selected ', contextWindowTokens: 20000 },
    { kind: 'turn_model_updated', model: 'synthetic fallback', modelPreset: 'primary', fallback: true, reauthProvider: 'synthetic-provider' },
    { kind: 'turn_model_updated', model: 'synthetic legacy', modelPreset: null, contextWindowTokens: null },
  ];
  const runtimeEvents: Extract<AgentEvent, { kind: 'runtime_model_updated' }>[] = [
    { kind: 'runtime_model_updated', model: 'synthetic default' },
    { kind: 'runtime_model_updated', model: ' selected default ', modelPreset: ' selected preset ' },
    { kind: 'runtime_model_updated', model: null },
  ];
  try {
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-model-events-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', PYTHONPATH: root, HOME: directory } });
    let output = '', errors = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { errors += data; });
    child.stdin.end(JSON.stringify([...events.map(event => ({ model: event.model, model_preset: event.modelPreset ?? null, context_window_tokens: event.contextWindowTokens ?? null, fallback: event.fallback ?? false, reauth_provider: event.reauthProvider ?? null })), ...runtimeEvents.map(event => ({ runtime: true, model: event.model, model_preset: event.modelPreset ?? null }))]));
    const [status] = await once(child, 'close'); assert.equal(status, 0, errors);
    assert.deepEqual([...events.map(event => ({ ...turnModelFrame(event), chat_id: 'synthetic-chat' })), ...runtimeEvents.flatMap(event => { const frame = runtimeModelFrame(event); return frame ? [frame] : []; })], JSON.parse(output));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
