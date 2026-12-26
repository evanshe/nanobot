import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewayPairingCommands } from '../src/gateway/pairing-command.ts';
test('pairing slash grammar, ten locales, private approval/denial/revoke and exact change notifications match the actual source owner', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-pairing-command-')), root = fileURLToPath(new URL('../../../', import.meta.url)), path = join(directory, 'config.json'), store = join(directory, 'pairing.json'), now = 2000000000, configuration = new GatewayConfiguration(path, { env: {} }); let notices = 0;
  try {
    await saveConfig(await loadConfig(path, { env: {} }), path); const commands = new GatewayPairingCommands(configuration, () => { notices++; }), initial = { approved: { websocket: ['synthetic-user'], 'synthetic-channel': ['synthetic-existing'] }, pending: { 'LIVE-CODE': { channel: 'synthetic-channel', sender_id: 'synthetic-sender', created_at: now - 20, expires_at: now + 90 }, 'EXPIRED-CODE': { channel: 'synthetic-channel', sender_id: 'synthetic-expired', created_at: now - 100, expires_at: now - 1 } } }, cases = ['en', 'zh-CN', 'zh-TW', 'fr', 'ja', 'ko', 'es', 'pt-BR', 'vi', 'id'].flatMap(locale => ['', 'list', 'list ignored', 'approve', 'approve LIVE-CODE ignored', 'approve EXPIRED-CODE', 'approve MISSING', 'deny', 'deny LIVE-CODE', 'deny MISSING', 'revoke', 'revoke synthetic-user', 'revoke synthetic-channel synthetic-existing', 'revoke synthetic-channel missing', 'revoke a b c', 'unknown', '\u0085approve\u001cLIVE-CODE'].map(args => ({ locale, args, initial })));
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-pairing-command-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', HOME: directory, PYTHONPATH: root } }), exit = once(child, 'close'); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ store: join(directory, 'python-pairing.json'), now, cases })); const [status] = await exit; assert.equal(status, 0, errors); const expected = JSON.parse(output);
    for (const [index, row] of cases.entries()) { await writeFile(store, JSON.stringify(initial), { mode: 0o600 }); const before = notices; assert.deepEqual(await commands.prepare(row.args, row.locale, new AbortController().signal, now), expected[index].prepared, row.locale + ':' + row.args); assert.deepEqual(JSON.parse(await readFile(store, 'utf8')), expected[index].state); assert.equal(notices - before, expected[index].notices); assert.equal((await stat(store)).mode & 0o777, 0o600); }
    const before = await readFile(store, 'utf8'), cancelled = new AbortController(); cancelled.abort(new Error('synthetic pairing cancellation')); await assert.rejects(commands.prepare('revoke synthetic-user', 'en', cancelled.signal, now), /synthetic pairing cancellation/); assert.equal(await readFile(store, 'utf8'), before); t.diagnostic(`${cases.length} real-source locale/grammar/private-state comparisons`);
  } finally { await configuration.drain(); await rm(directory, { recursive: true, force: true }); }
});
