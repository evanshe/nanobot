import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConfigObject } from '../src/config/decoder.ts';
const checkout = fileURLToPath(new URL('../../../', import.meta.url));
async function command(executable: string, args: string[], environment?: NodeJS.ProcessEnv): Promise<string> {
  const child = spawn(executable, args, { cwd: checkout, env: environment }); let output = '', errors = '';
  child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); const [status] = await once(child, 'close'); assert.equal(status, 0, output + errors); return output;
}
function launch(entry: string, profile: string, directory: string): { child: ChildProcessWithoutNullStreams; ready: Promise<ConfigObject>; diagnostics(): string } {
  const child = spawn(entry, ['gateway', '--runtime', 'typescript', '--pilot-profile', profile, '--foreground'], { cwd: directory, env: { HOME: directory, PATH: '', LANG: 'C.UTF-8' } }); let output = '', errors = '';
  child.stderr.on('data', bytes => { errors += bytes; });
  const ready = new Promise<ConfigObject>((resolve, reject) => { const timeout = setTimeout(() => reject(new Error('installed readiness timeout: ' + output + errors)), 45000); child.stdout.on('data', bytes => { output += bytes; for (const line of output.split('\n')) { try { const value = JSON.parse(line); if (value.ready === true) { clearTimeout(timeout); resolve(value); return; } } catch {} } }); child.once('close', status => { clearTimeout(timeout); reject(new Error('installed gateway exited before readiness: ' + status + '\n' + output + errors)); }); });
  return { child, ready, diagnostics: () => output + errors };
}
async function stop(child: ChildProcessWithoutNullStreams): Promise<void> { if (child.exitCode !== null) return; const closed = once(child, 'close'); child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 15000); try { const [status] = await closed; assert.equal(status, 0); } finally { clearTimeout(timer); } }

test('actual offline wheel installs an explicit private pilot with pinned local assets, independent identity, lease and tamper refusal', { timeout: 180000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-stage5-installed-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const installation = join(directory, 'installation'), source = { configRoot: join(directory, 'source-config'), stateRoot: join(directory, 'source-state'), workspaceRoot: join(directory, 'source-workspace') };
  for (const path of Object.values(source)) await mkdir(path, { mode: 0o700 });
  const provider = createServer((_request, response) => { response.writeHead(500); response.end('unexpected model execution'); }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); t.after(() => { provider.closeAllConnections(); provider.close(); }); const address = provider.address(); assert.ok(address && typeof address !== 'string');
  await writeFile(join(source.configRoot, 'config.json'), JSON.stringify({ agents: { defaults: { workspace: source.workspaceRoot } }, tools: { exec: { enable: false }, web: { enable: false } } }));
  const services = join(directory, 'services.json'); await writeFile(services, JSON.stringify({ providers: [{ providerBase: `http://127.0.0.1:${address.port}/v1`, apiKey: 'SYNTHETIC_INSTALLED_KEY' }], httpOrigins: [] }), { mode: 0o600 });
  await command(join(checkout, '.venv/bin/python'), [join(checkout, 'scripts/install_ts_gateway_pilot.py'), '--destination', installation, '--node', process.execPath]);
  const python = join(installation, 'python-env/bin/python'), profile = join(directory, 'pilot/pilot.json');
  await command(python, ['-IB', '-m', 'nanobot.cli.typescript_pilot_profile', '--source-config', source.configRoot, '--source-state', source.stateRoot, '--source-workspace', source.workspaceRoot, '--destination', join(directory, 'pilot'), '--services', services, '--model', 'synthetic-model', '--provenance', 'synthetic-fixture', '--source-stopped'], { HOME: directory, PATH: '', LANG: 'C.UTF-8' });
  const manifest = JSON.parse(await readFile(join(installation, 'installation.json'), 'utf8'));
  assert.ok(manifest.wheel.endsWith('.whl')); assert.equal(manifest.tui.sha256, createHash('sha256').update(await readFile(join(installation, 'nanobot-tui'))).digest('hex'));
  assert.match(await command(python, ['-IB', '-c', 'import nanobot,importlib.metadata;print(nanobot.__file__);print(importlib.metadata.version("nanobot-ai"))'], { HOME: directory, PATH: '', LANG: 'C.UTF-8' }), new RegExp(installation + '/python/nanobot'));
  const first = launch(join(installation, 'nanobot'), profile, directory); t.after(() => stop(first.child)); const ready = await first.ready;
  const url = String(ready.url), config = JSON.parse(await readFile(join(directory, 'pilot/config/config.json'), 'utf8')), secret = config.channels.websocket.tokenIssueSecret;
  assert.equal((await fetch(url + '/webui/bootstrap')).status, 401);
  const bootstrap = await (await fetch(url + '/webui/bootstrap', { headers: { Authorization: 'Bearer ' + secret } })).json();
  assert.deepEqual(bootstrap.terminal.webui.capabilities, []);
  assert.equal(await (await fetch(url + '/')).text(), await readFile(join(installation, 'python/nanobot/web/dist/index.html'), 'utf8'));
  const competing = spawn(join(installation, 'nanobot'), ['gateway', '--runtime', 'typescript', '--pilot-profile', profile], { env: { HOME: directory, PATH: '', LANG: 'C.UTF-8' } }); let conflict = ''; competing.stderr.on('data', bytes => { conflict += bytes; }); const [status] = await once(competing, 'close'); assert.notEqual(status, 0, conflict);
  await stop(first.child);
  const second = launch(join(installation, 'nanobot'), profile, directory); t.after(() => stop(second.child)); const restarted = await second.ready; assert.notEqual((restarted.terminal as ConfigObject).gatewayId, (ready.terminal as ConfigObject).gatewayId);
  assert.equal((await fetch(String(restarted.url) + '/api/sessions', { headers: { Authorization: 'Bearer ' + bootstrap.api_token } })).status, 401); await stop(second.child);
  const asset = join(installation, 'python/nanobot/web/dist/index.html'); await chmod(asset, 0o600); await writeFile(asset, 'changed executable asset');
  const altered = launch(join(installation, 'nanobot'), profile, directory); await assert.rejects(altered.ready, /installed pilot payload bytes changed/);
  t.diagnostic('Offline installed same-version wheel, bundled Node and TUI hashes, empty PATH, copied private profile, actual public HTTP, exclusive process lease, restart identity/credential rejection and executable-byte tamper refusal');
});
