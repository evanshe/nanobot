import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const installed = process.env.NANOBOT_CUTOVER_PYTHON;
const snapshotFixture = fileURLToPath(new URL('./legacy-cutover-snapshot.py', import.meta.url));

test('installed Python and TypeScript share a fenced profile and retain new turns after rollback', {
  skip: !installed && 'provide NANOBOT_CUTOVER_PYTHON from a Linux TypeScript wheel',
  timeout: 600_000,
}, async t => {
  assert.ok(installed);
  const account = await mkdtemp(join(tmpdir(), 'nanobot-legacy-cutover-'));
  t.diagnostic('Private cutover fixture: ' + account);
  const home = join(account, 'instance'), configDir = join(home, 'config'), workspace = join(home, 'workspace');
  const configPath = join(configDir, 'config.json');
  const children = new Set<ReturnType<typeof spawn>>();
  const cleanup: string[][] = [];
  const env = {
    HOME: account, USERPROFILE: account, PATH: '', LANG: 'C.UTF-8', COLUMNS: '300',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
  };
  function run(args: string[]) {
    const child = spawn(installed!, args, { cwd: account, env });
    children.add(child);
    let stdout = '', stderr = '';
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    const done = once(child, 'close').then(([status, signal]) => {
      children.delete(child);
      return { status, signal, stdout, stderr };
    });
    return { child, done };
  }
  async function dispatch(args: string[]) {
    const result = await run(args).done;
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  }
  const cli = ['-m', 'nanobot'];
  const cutover = (action: string, ...args: string[]) =>
    [...cli, 'gateway', 'cutover', action, '--profile-home', home, ...args];
  async function inspect() {
    const result = await dispatch(cutover('inspect'));
    return JSON.parse(result);
  }
  t.after(async () => {
    for (const child of children) child.kill('SIGKILL');
    for (const command of cleanup) await run(command).done;
    if (process.env.NANOBOT_CUTOVER_KEEP !== '1') await rm(account, { recursive: true, force: true });
  });

  async function listen(port = 0) {
    const server = createServer();
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return { server, port: address.port };
  }
  async function sparePort() {
    const { server, port } = await listen();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    return port;
  }
  const { server, port: providerPort } = await listen();
  t.after(() => { server.closeAllConnections(); server.close(); });
  const requests: string[] = [];
  const verificationPrompt = 'Reply with the single word ready to confirm this runtime handoff.';
  const countVerificationRequests = () => requests.filter(prompt => prompt === verificationPrompt || prompt.startsWith(verificationPrompt + '\n')).length;
  const modelContext = new Map<string, unknown>();
  function expectModelReplay(prompt: string, earlier: RegExp) {
    const request = [...modelContext].find(([last]) => last === prompt || last.startsWith(prompt + '\n'));
    assert.ok(request, `model request did not carry the new input ${prompt}`);
    assert.match(JSON.stringify(request[1]), earlier);
  }
  let failVerification = false;
  server.on('request', (request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const parsed = JSON.parse(body);
      const prompt = String(parsed.messages?.at(-1)?.content ?? '');
      requests.push(prompt);
      modelContext.set(prompt, parsed.messages);
      const verification = prompt.includes('confirm this runtime handoff');
      if (failVerification && verification) {
        response.writeHead(400, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Synthetic verification failure' } }));
        return;
      }
      const content = verification ? 'ready' : 'reply to ' + prompt;
      const base = { id: 'chatcmpl-cutover', created: 1, model: 'cutover-model' };
      const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
      if (parsed.stream) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }) +
          '\n\ndata: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }) + '\n\ndata: [DONE]\n\n');
      } else {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage }));
      }
    });
  });

  const appPort = await sparePort(), operator = await sparePort();
  for (const path of [home, configDir, join(configDir, 'sessions'), workspace, join(workspace, 'memory'), join(configDir, 'media')]) {
    await mkdir(path, { mode: 0o700 });
  }
  const config = JSON.stringify({
    agents: { defaults: { workspace, model: 'cutover-model', provider: 'openai', dream: { enabled: false },
      langfuseEnabled: false, idleCompactAfterMinutes: 0 } },
    gateway: { host: '127.0.0.1', port: operator, heartbeat: { enabled: false } },
    providers: { openai: { apiBase: 'http://127.0.0.1:' + providerPort + '/v1', apiKey: 'fixture-key' } },
    channels: { websocket: { enabled: true, host: '127.0.0.1', port: appPort, path: '/ws',
      tokenIssueSecret: 'cutover-fixture-secret', websocketRequiresToken: true } },
    tools: { file: { enable: false }, exec: { enable: false }, web: { enable: false }, cliApps: { enable: false } },
    transcription: { enabled: false },
  });
  await writeFile(configPath, config, { mode: 0o600 });
  const memory = join(workspace, 'memory', 'MEMORY.md'), attachment = join(configDir, 'media', 'fixture.txt');
  await writeFile(memory, 'legacy memory\n', { mode: 0o600 });
  await writeFile(attachment, 'legacy attachment\n', { mode: 0o600 });
  const pythonGateway = [...cli, '--home', home, 'gateway'];
  const stopPython = [...pythonGateway, 'stop', '--config', configPath];
  cleanup.push(stopPython);
  const timeout = async <T>(probe: () => Promise<T | undefined>): Promise<T> => {
    for (let attempt = 0; attempt < 160; attempt++) {
      const result = await probe();
      if (result !== undefined) return result;
      await delay(200);
    }
    assert.fail('local gateway did not reach its expected state');
  };
  async function interruptCoordinator(point: 'before' | 'after' | 'smoke' | 'intent') {
    const marker = join(account, 'interrupted-' + point);
    // Stop only the coordinator at the activation write. The public CLI and
    // detached installed gateways perform the rest of the handoff unchanged.
    const interrupt = `
import os, runpy, signal, sys
from pathlib import Path
from nanobot import runtime_cutover

point, marker = sys.argv[1:3]
write = runtime_cutover._write
smoke = runtime_cutover._smoke_turn
def halt():
    Path(marker).touch()
    os.kill(os.getpid(), signal.SIGSTOP)
def boundary(path, value):
    if path.name == "activation.json" and point == "before":
        halt()
    write(path, value)
    if path.name == "activation.json" and point == "after":
        halt()
runtime_cutover._write = boundary
async def after_smoke(profile, job):
    await smoke(profile, job)
    halt()
async def before_dispatch(profile, job):
    assert job.chat_id is not None
    halt()
if point == "smoke":
    runtime_cutover._smoke_turn = after_smoke
if point == "intent":
    runtime_cutover._smoke_turn = before_dispatch
sys.argv = ["nanobot", *sys.argv[3:]]
runpy.run_module("nanobot", run_name="__main__")
`;
    const coordinator = run(['-c', interrupt, point, marker, ...cutover('resume').slice(cli.length)]);
    await timeout(async () => {
      if (coordinator.child.exitCode !== null) assert.fail((await coordinator.done).stderr || 'coordinator exited before its checkpoint');
      return access(marker).then(() => true, () => undefined);
    });
    assert.equal(coordinator.child.kill('SIGKILL'), true);
    assert.equal((await coordinator.done).signal, 'SIGKILL');
    return inspect();
  }
  async function active() {
    await timeout(async () => {
      try {
        const result = await fetch('http://127.0.0.1:' + operator + '/health');
        const body = await result.json();
        return result.ok && body.ready === true && body.maintenance === false ? true : undefined;
      } catch {
        return undefined;
      }
    });
  }
  const base = 'http://127.0.0.1:' + appPort;
  async function bootstrap() {
    const response = await fetch(base + '/webui/bootstrap', { headers: { Authorization: 'Bearer cutover-fixture-secret' } });
    assert.equal(response.status, 200);
    return await response.json();
  }
  async function turn(chat: string, content: string, attachmentText?: string) {
    const session = await bootstrap();
    const turnId = 'fixture:' + randomUUID();
    const socket = new WebSocket('ws://127.0.0.1:' + appPort + session.ws_path + '?token=' + session.token);
    try {
      const ready = once(socket, 'message');
      const completion = new Promise<void>((resolve, reject) => {
        socket.on('error', reject);
        socket.on('message', data => {
          const frame = JSON.parse(data.toString());
          if (frame.event === 'error') reject(new Error(JSON.stringify(frame)));
          if (frame.event === 'turn_end' && frame.chat_id === chat && frame.turn_id === turnId) {
            if ((frame.outcome ?? 'completed') === 'completed') resolve();
            else reject(new Error(JSON.stringify(frame)));
          }
        });
      });
      await once(socket, 'open');
      const frame: Record<string, unknown> = { type: 'message', content, chat_id: chat, turn_id: turnId, webui: true };
      if (attachmentText) {
        const [data] = await ready;
        const capability = JSON.parse(String(data)).upload;
        const response = await fetch(base + capability.path, { method: 'POST', body: attachmentText,
          headers: { Authorization: 'Bearer ' + capability.token, 'Content-Type': 'text/csv', 'X-Attachment-Name': 'legacy.csv' } });
        assert.equal(response.status, 201);
        frame.media = [{ reference: (await response.json()).reference, name: 'legacy.csv' }];
      }
      socket.send(JSON.stringify(frame));
      await Promise.race([completion, delay(20_000, undefined, { ref: false }).then(() => assert.fail('model turn timed out'))]);
    } finally {
      socket.terminate();
    }
  }
  async function thread(chat: string) {
    const session = await bootstrap();
    const response = await fetch(base + '/api/sessions/' + encodeURIComponent('websocket:' + chat) + '/webui-thread', {
      headers: { Authorization: 'Bearer ' + session.api_token },
    });
    assert.equal(response.status, 200);
    return JSON.stringify(await response.json());
  }
  async function expectAttachment(chat: string, text: string) {
    const history = await thread(chat);
    const events = JSON.parse(history).events as Array<{ media_urls?: Array<{ url: string }> }>;
    const descriptor = events.flatMap(event => event.media_urls ?? []).find(item => item.url.startsWith('/api/media/'));
    assert.ok(descriptor, history);
    const response = await fetch(base + descriptor.url);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), text);
  }

  await dispatch([...pythonGateway, '--runtime', 'python', '--background', '--config', configPath, '--port', String(operator)]);
  await active();
  const chat = randomUUID();
  const legacyMediaChat = randomUUID(), legacyMediaText = 'column\nlegacy-record\n';
  await turn(chat, 'original Python turn');
  assert.match(await thread(chat), /reply to original Python turn/);
  await turn(legacyMediaChat, 'original Python attachment turn', legacyMediaText);
  await expectAttachment(legacyMediaChat, legacyMediaText);
  const blockedWhileRunning = await run(cutover('begin', '--target', 'typescript', '--operator-port', String(operator))).done;
  assert.notEqual(blockedWhileRunning.status, 0);
  assert.match(blockedWhileRunning.stderr, /data is in use/);
  await dispatch(stopPython);

  const workspaceId = (await readFile(join(workspace, '.nanobot', 'workspace-id'), 'utf8')).trim();
  const database = join(configDir, 'sessions', workspaceId, 'sessions.sqlite3');
  const sessionKey = 'websocket:' + chat;
  await dispatch(['-I', snapshotFixture, 'seed-wal', database, sessionKey]);
  assert.ok((await stat(database + '-wal')).size > 32);

  const { server: occupied } = await listen(appPort);
  t.after(() => occupied.close());
  const killed = run(cutover('begin', '--target', 'typescript', '--operator-port', String(operator)));
  const pending = await timeout(async () => {
    const state = await inspect();
    return state.job?.phase === 'prepared' ? state : undefined;
  });
  const manifest = pending.profile_manifest;
  const backupDirectory = (job: { id: string }) => join(manifest, '..', 'jobs', job.id, 'backup');
  async function snapshot(job: { id: string }, ...inputs: string[]) {
    const report = JSON.parse(await dispatch(['-I', snapshotFixture, 'verify', database, sessionKey, backupDirectory(job), ...inputs]));
    t.diagnostic(`Verified backup ${job.id} ${report.entries} entries, WAL ${report.walBytes} bytes, SHA-256 ${report.sha256}`);
    return report;
  }
  const stopTS = [...cli, 'gateway', 'stop', '--pilot-profile', manifest];
  cleanup.unshift(stopTS);
  const originalBackupDir = backupDirectory(pending.job);
  const firstBackup = join(originalBackupDir, 'receipt.json');
  const originalArchivePath = join(originalBackupDir, 'data.zip');
  const originalSnapshot = await readFile(firstBackup, 'utf8');
  assert.equal(killed.child.kill('SIGKILL'), true);
  assert.equal((await killed.done).signal, 'SIGKILL');
  const denied = await run([...pythonGateway, '--runtime', 'python', '--foreground', '--config', configPath]).done;
  assert.match(denied.stderr, /reserved by an unfinished update/);
  const unit = await dispatch([...pythonGateway, 'install-service', '--manager', 'systemd', '--dry-run',
    '--config', configPath, '--port', String(operator)]);
  const service = /^ExecStart=(.+)$/mu.exec(unit)?.[1].split(' ');
  assert.ok(service);
  assert.ok(service.includes('--runtime') && service.includes('python'));
  const deniedService = await run(service.slice(1)).done;
  assert.match(deniedService.stderr, /reserved by an unfinished update/);

  const failedStartup = run(cutover('resume', '--park'));
  const candidateLog = join(manifest, '..', 'logs', 'gateway.log');
  await timeout(async () => {
    const log = await readFile(candidateLog, 'utf8').catch(() => '');
    return log.includes('EADDRINUSE') ? true : undefined;
  });
  failedStartup.child.kill('SIGKILL');
  await failedStartup.done;
  await run(stopTS).done;
  await new Promise<void>((resolve, reject) => occupied.close(error => error ? reject(error) : resolve()));
  const parked = JSON.parse(await dispatch(cutover('resume', '--park')));
  assert.equal(parked.job.id, pending.job.id);
  assert.equal(parked.job.phase, 'parked');
  assert.equal((await fetch(base + '/health')).status, 503);
  // Recreate a coordinator interrupted after launch but before recording verification.
  const jobPath = join(manifest, '..', 'jobs', pending.job.id, 'job.json');
  await writeFile(jobPath + '.fault', JSON.stringify({ ...parked.job, phase: 'prepared', run_id: null }), { mode: 0o600 });
  await rename(jobPath + '.fault', jobPath);
  type VerificationJob = { id: string; chat_id: string; candidate: string; verification_id?: string | null };
  const terminalFixture = `
import json, sqlite3, sys
from pathlib import Path

database, chat, turn, action = sys.argv[1:5]
key = "websocket:" + chat
path = Path(database).as_uri() + ("?mode=ro" if action in ("read", "absent") else "?mode=rw")
with sqlite3.connect(path, uri=True) as db:
    if action == "absent":
        for table, column in (("sessions", "key"), ("messages", "session_key"), ("history_entries", "session_key")):
            assert not db.execute(f"SELECT 1 FROM {table} WHERE {column}=? LIMIT 1", (key,)).fetchone(), table
    elif action == "read":
        rows = db.execute(
            "SELECT * FROM history_entries WHERE session_key=? AND kind='completion' "
            "AND json_extract(record, '$.turn_id')=?", (key, turn),
        ).fetchall()
        assert len(rows) == 1, rows
        print(json.dumps(rows[0]))
    else:
        row = json.loads(sys.argv[5])
        db.execute("DELETE FROM history_entries WHERE (session_key, turn_ordinal, position) IN "
                   "((?, ?, ?), (?, ?, ?))", (*row[:3], "websocket:wrong-fixture-chat", *row[1:3]))
        fact = json.loads(row[4])
        if action == "wrong-chat":
            row[0] = "websocket:wrong-fixture-chat"
        elif action == "wrong-turn":
            fact["turn_id"] = "fixture:other-turn"
        elif action in ("failed", "cancelled"):
            fact["content"]["outcome"] = action
        elif action == "incomplete":
            fact["content"]["transcript_incomplete"] = True
        if action not in ("restore", "partial-answer"):
            row[4] = json.dumps(fact)
        if action != "partial-answer":
            db.execute("INSERT INTO history_entries VALUES (?, ?, ?, ?, ?)", row)
`;
  async function verificationRow(job: VerificationJob, outcome = 'completed') {
    const turn = 'cutover:' + (job.verification_id ?? job.id);
    assert.ok(job.chat_id);
    const row = JSON.parse(await dispatch(['-c', terminalFixture, database, job.chat_id, turn, 'read']));
    const record = JSON.parse(row[4]);
    assert.equal(row[0], 'websocket:' + job.chat_id);
    assert.equal(record.turn_id, turn);
    assert.equal(record.phase, 'complete');
    assert.equal(record.content.outcome, outcome);
    assert.equal(record.content.transcript_incomplete, undefined);
    t.diagnostic(`Durable verification ${job.candidate} ${job.chat_id} ${turn} ${outcome}`);
    return row;
  }
  const historyMutation = `
import json, sqlite3, sys

field, action, key = sys.argv[2:5]
table, key_column, change = {
    "metadata": ("sessions", "key", "json_set(metadata, '$.corrupt_startup', json('true'))"),
    "last_archived": ("sessions", "key", "last_archived + 1"),
    "user_preview": ("history_heads", "session_key", "'fixture changed display preview'"),
}[field]
with sqlite3.connect(sys.argv[1]) as db:
    if action in ("read", "change"):
        value = db.execute(f"SELECT {field} FROM {table} WHERE {key_column}=?", (key,)).fetchone()[0]
        print(json.dumps(value))
    if action == "change":
        db.execute(f"UPDATE {table} SET {field}={change} WHERE {key_column}=?", (key,))
    elif action == "restore":
        db.execute(f"UPDATE {table} SET {field}=? WHERE {key_column}=?", (json.loads(sys.argv[5]), key))
`;
  type HistoryField = 'metadata' | 'last_archived' | 'user_preview';
  async function editHistory(field: HistoryField, action: 'read' | 'change' | 'restore', value?: string | number) {
    const result = await dispatch(['-c', historyMutation, database, field, action, sessionKey,
      ...(value === undefined ? [] : [JSON.stringify(value)])]);
    return action === 'restore' ? undefined : JSON.parse(result);
  }
  const originalMetadata = await editHistory('metadata', 'change');
  for (let attempt = 0; attempt < 2; attempt++) {
    const refused = await run(cutover('resume')).done;
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /changed committed session history/);
    assert.equal((await inspect()).job.phase, 'prepared');
    assert.equal((await fetch(base + '/health')).status, 503);
  }
  await editHistory('metadata', 'restore', originalMetadata);
  const reverified = JSON.parse(await dispatch(cutover('resume', '--park')));
  assert.equal(reverified.job.run_id, parked.job.run_id);

  async function expectHistoryRefusal(action: 'resume' | 'rollback') {
    const calls = requests.length;
    for (const field of ['last_archived', 'user_preview'] as const) {
      const prior = await editHistory(field, 'change');
      const changed = await editHistory(field, 'read');
      assert.notEqual(prior, changed);
      try {
        const failed = await run(cutover(action)).done;
        assert.notEqual(failed.status, 0, `${action}: ${field}`);
        assert.match(failed.stderr, /changed committed session history/);
        assert.deepEqual(await inspect(), reverified);
        assert.equal(await editHistory(field, 'read'), changed);
        assert.equal(await readFile(firstBackup, 'utf8'), originalSnapshot);
        assert.equal(requests.length, calls);
        if (action === 'resume') assert.equal((await fetch(base + '/health')).status, 503);
      } finally {
        await editHistory(field, 'restore', prior);
      }
    }
  }
  await expectHistoryRefusal('resume');
  assert.deepEqual(JSON.parse(await dispatch(cutover('resume', '--park'))), reverified);

  await editHistory('metadata', 'change');
  const historyRefusal = await run(cutover('rollback')).done;
  assert.notEqual(historyRefusal.status, 0);
  assert.match(historyRefusal.stderr, /changed committed session history/);
  assert.deepEqual((await inspect()).job, reverified.job);
  assert.equal(await readFile(firstBackup, 'utf8'), originalSnapshot);
  const deniedAfterHistory = await run([...pythonGateway, '--runtime', 'python', '--foreground', '--config', configPath]).done;
  assert.match(deniedAfterHistory.stderr, /reserved by an unfinished update/);
  assert.equal(JSON.parse(await editHistory('metadata', 'read')).corrupt_startup, true);
  await editHistory('metadata', 'restore', originalMetadata);
  await expectHistoryRefusal('rollback');

  const callsBeforeBackupRefusal = requests.length;
  await rename(originalBackupDir, originalBackupDir + '.unavailable');
  await writeFile(attachment, 'late startup data\n');
  const missing = await run(cutover('rollback')).done;
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /original cutover snapshot is missing/);
  await assert.rejects(readFile(firstBackup, 'utf8'), { code: 'ENOENT' });
  assert.equal(await readFile(attachment, 'utf8'), 'late startup data\n');
  assert.equal((await inspect()).job.id, pending.job.id);
  const stillReserved = await run([...pythonGateway, '--runtime', 'python', '--foreground', '--config', configPath]).done;
  assert.match(stillReserved.stderr, /reserved by an unfinished update/);
  await rename(originalBackupDir + '.unavailable', originalBackupDir);
  assert.equal(await readFile(firstBackup, 'utf8'), originalSnapshot);
  const originalArchive = await readFile(originalArchivePath);
  const changedArchive = Buffer.from(originalArchive);
  changedArchive[0] ^= 1;
  await writeFile(originalArchivePath, changedArchive);
  try {
    const changed = await run(cutover('rollback')).done;
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /original pre-update backup checksum changed/);
    assert.deepEqual(await readFile(originalArchivePath), changedArchive);
    assert.equal(await readFile(firstBackup, 'utf8'), originalSnapshot);
    assert.equal(await readFile(attachment, 'utf8'), 'late startup data\n');
    assert.deepEqual(await inspect(), reverified);
    assert.equal(requests.length, callsBeforeBackupRefusal);
    const deniedAfterBackupChange = await run([...pythonGateway, '--runtime', 'python', '--foreground', '--config', configPath]).done;
    assert.match(deniedAfterBackupChange.stderr, /reserved by an unfinished update/);
  } finally {
    await writeFile(originalArchivePath, originalArchive);
  }
  await writeFile(attachment, 'legacy attachment\n');
  const rolledBack = JSON.parse(await dispatch(cutover('rollback')));
  assert.equal(rolledBack.owner, 'python');
  assert.equal(rolledBack.job.id, pending.job.id);
  assert.equal(rolledBack.job.rollback, true);
  await verificationRow(rolledBack.job);
  const originalReport = await snapshot(rolledBack.job, 'original Python turn');
  assert.ok(originalReport.walBytes > 32);
  assert.equal(await readFile(firstBackup, 'utf8'), originalSnapshot);
  assert.match(await thread(chat), /reply to original Python turn/);
  await expectAttachment(legacyMediaChat, legacyMediaText);
  await dispatch(stopPython);

  const forward = JSON.parse(await dispatch(cutover('begin', '--target', 'typescript', '--operator-port', String(operator))));
  const forwardReport = await snapshot(forward.job, 'original Python turn');
  const activation = join(manifest, '..', 'jobs', forward.job.id, 'activation.json');
  const callsBeforeActivation = requests.length;
  const beforePublication = await interruptCoordinator('before');
  assert.equal(beforePublication.owner, 'python');
  assert.equal(beforePublication.job.phase, 'activating');
  assert.equal(beforePublication.job.run_id, forward.job.run_id);
  await assert.rejects(access(activation), { code: 'ENOENT' });
  const reparking = JSON.parse(await dispatch(cutover('resume', '--park')));
  assert.equal(reparking.owner, 'python');
  assert.equal(reparking.job.phase, 'parked');
  assert.equal(reparking.job.run_id, forward.job.run_id);
  assert.equal((await fetch(base + '/health')).status, 503);
  await dispatch(stopTS);
  const replacement = JSON.parse(await dispatch(cutover('resume', '--park')));
  assert.equal(replacement.owner, 'python');
  assert.equal(replacement.job.id, forward.job.id);
  assert.equal(replacement.job.phase, 'parked');
  assert.notEqual(replacement.job.run_id, forward.job.run_id);
  assert.equal((await fetch(base + '/health')).status, 503);
  await assert.rejects(access(activation), { code: 'ENOENT' });
  assert.equal(requests.length, callsBeforeActivation);

  const afterPublication = await interruptCoordinator('after');
  assert.equal(afterPublication.owner, 'python');
  assert.equal(afterPublication.job.phase, 'activating');
  assert.equal(afterPublication.job.run_id, replacement.job.run_id);
  assert.equal(JSON.parse(await readFile(activation, 'utf8')).run_id, replacement.job.run_id);
  await active();
  for (const stopCandidate of [false, true]) {
    if (stopCandidate) await dispatch(stopTS);
    const refused = await run(cutover('resume', '--park')).done;
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /Activation has already been approved/);
    assert.deepEqual(await inspect(), afterPublication);
    assert.equal(requests.length, callsBeforeActivation);
  }
  const deniedAfterPublication = await run([...pythonGateway, '--runtime', 'python', '--foreground', '--config', configPath]).done;
  assert.match(deniedAfterPublication.stderr, /reserved by an unfinished update/);

  const interruptedSmoke = await interruptCoordinator('smoke');
  assert.equal(interruptedSmoke.owner, 'python');
  assert.equal(interruptedSmoke.job.phase, 'activating');
  assert.notEqual(interruptedSmoke.job.run_id, replacement.job.run_id);
  const successfulRow = await verificationRow(interruptedSmoke.job);
  const verificationCalls = requests.length;
  for (const fault of ['wrong-chat', 'wrong-turn', 'failed', 'cancelled', 'incomplete', 'partial-answer']) {
    const edit = (action: string) => dispatch(['-c', terminalFixture, database, interruptedSmoke.job.chat_id,
      'cutover:' + interruptedSmoke.job.id, action, JSON.stringify(successfulRow)]);
    await edit(fault);
    try {
      const refused = await run(cutover('resume')).done;
      assert.notEqual(refused.status, 0, fault);
      assert.match(refused.stderr, /lacks durable successful completion/, fault);
      assert.deepEqual(await inspect(), interruptedSmoke);
      assert.equal(requests.length, verificationCalls, fault);
    } finally {
      await edit('restore');
    }
  }
  const deniedAfterTerminalFault = await run([...pythonGateway, '--runtime', 'python', '--foreground', '--config', configPath]).done;
  assert.match(deniedAfterTerminalFault.stderr, /reserved by an unfinished update/);
  const alreadySuccessful = await run(cutover('reverify')).done;
  assert.notEqual(alreadySuccessful.status, 0);
  assert.match(alreadySuccessful.stderr, /Reverify requires a settled failed or cancelled verification/);
  assert.deepEqual(await inspect(), interruptedSmoke);
  assert.equal(requests.length, verificationCalls);
  const ts = JSON.parse(await dispatch(cutover('resume')));
  assert.equal(ts.owner, 'typescript');
  assert.equal(ts.job.phase, 'complete');
  assert.equal(ts.job.run_id, interruptedSmoke.job.run_id);
  assert.equal(ts.job.chat_id, interruptedSmoke.job.chat_id);
  assert.equal(requests.length, verificationCalls);
  assert.deepEqual((await bootstrap()).terminal.webui.capabilities, ['webui.runtime-cutover.v1']);
  assert.equal((await fetch(base + '/api/attachments', { method: 'POST' })).status, 501);
  assert.match(await thread(chat), /reply to original Python turn/);
  await expectAttachment(legacyMediaChat, legacyMediaText);
  await turn(chat, 'TypeScript follow-up');
  assert.match(await thread(chat), /reply to TypeScript follow-up/);
  expectModelReplay('TypeScript follow-up', /original Python turn/);
  const alias = join(account, 'alternate-config.json');
  await symlink(configPath, alias);
  const sdk = await run(['-c', 'import sys; from nanobot import Nanobot; Nanobot.from_config(sys.argv[1])', alias]).done;
  assert.match(sdk.stderr, /owned by the typescript runtime/);
  const otherConfig = join(account, 'separate.json');
  const nested = join(workspace, 'nested');
  await writeFile(otherConfig, config.replace(workspace, nested), { mode: 0o600 });
  const overlapping = await run([...cli, 'gateway', '--runtime', 'python', '--foreground',
    '--config', otherConfig, '--workspace', nested]).done;
  assert.match(overlapping.stderr, /owned by the typescript runtime/);
  const parallelTS = await run([...cli, 'gateway', '--runtime', 'typescript', '--pilot-profile', manifest, '--foreground']).done;
  assert.notEqual(parallelTS.status, 0);
  await dispatch(stopTS);

  const python = JSON.parse(await dispatch(cutover('rollback')));
  assert.equal(python.owner, 'python');
  assert.notEqual(python.job.id, ts.job.id);
  assert.equal(python.job.rollback, true);
  await verificationRow(python.job);
  const reverseReport = await snapshot(python.job, 'original Python turn', 'TypeScript follow-up');
  const history = await thread(chat);
  assert.match(history, /reply to original Python turn/);
  assert.match(history, /reply to TypeScript follow-up/);
  await expectAttachment(legacyMediaChat, legacyMediaText);
  await turn(chat, 'Python after rollback');
  assert.match(await thread(chat), /reply to Python after rollback/);
  expectModelReplay('Python after rollback', /TypeScript follow-up/);
  assert.equal(await readFile(configPath, 'utf8'), config);
  assert.equal(await readFile(memory, 'utf8'), 'legacy memory\n');
  assert.equal(await readFile(attachment, 'utf8'), 'legacy attachment\n');
  assert.equal(requests.filter(prompt => prompt.startsWith('TypeScript follow-up')).length, 1);
  const archives = await readdir(join(manifest, '..', 'jobs'));
  assert.ok(archives.includes(ts.job.id) && archives.includes(python.job.id));
  for (const [job, archived] of [[rolledBack.job, originalReport], [forward.job, forwardReport], [python.job, reverseReport]]) {
    const directory = backupDirectory(job);
    assert.equal(createHash('sha256').update(await readFile(join(directory, 'data.zip'))).digest('hex'), archived.sha256);
    assert.equal(JSON.parse(await readFile(join(directory, 'receipt.json'), 'utf8')).archive_sha256, archived.sha256);
  }

  await dispatch(stopPython);
  const callsBeforeRepeatedRollback = requests.length;
  assert.deepEqual(JSON.parse(await dispatch(cutover('rollback'))), python);
  assert.equal(requests.length, callsBeforeRepeatedRollback);
  failVerification = true;
  await dispatch(cutover('begin', '--target', 'typescript', '--operator-port', String(operator)));
  const failedSmoke = await run(cutover('resume')).done;
  assert.notEqual(failedSmoke.status, 0);
  assert.match(failedSmoke.stderr, /verification turn ended without success/);
  const failedState = await inspect();
  assert.equal(failedState.owner, 'python');
  assert.equal(failedState.job.phase, 'activating');
  await verificationRow(failedState.job, 'failed');
  assert.match(await thread(chat), /reply to Python after rollback/);
  await expectAttachment(legacyMediaChat, legacyMediaText);
  const callsAfterFailure = requests.length;
  for (const stopCandidate of [false, true]) {
    if (stopCandidate) await dispatch(stopTS);
    const failedRetry = await run(cutover('resume')).done;
    assert.notEqual(failedRetry.status, 0);
    assert.match(failedRetry.stderr, /lacks durable successful completion/);
    assert.deepEqual(await inspect(), failedState);
    assert.equal(requests.length, callsAfterFailure);
  }
  const deniedAfterFailedVerification = await run([...pythonGateway, '--runtime', 'python', '--foreground', '--config', configPath]).done;
  assert.match(deniedAfterFailedVerification.stderr, /reserved by an unfinished update/);

  const failedReceipt = join(backupDirectory(failedState.job), 'receipt.json');
  const receiptBeforeRollback = await readFile(failedReceipt, 'utf8');
  const failedRollback = await run(cutover('rollback')).done;
  assert.notEqual(failedRollback.status, 0);
  assert.match(failedRollback.stderr, /verification turn ended without success/);
  const failedReturn = await inspect();
  assert.equal(failedReturn.owner, 'python');
  assert.equal(failedReturn.job.id, failedState.job.id);
  assert.equal(failedReturn.job.candidate, 'python');
  assert.equal(failedReturn.job.phase, 'activating');
  assert.equal(failedReturn.job.rollback, true);
  assert.notEqual(failedReturn.job.chat_id, failedState.job.chat_id);
  await verificationRow(failedReturn.job, 'failed');
  assert.match(await thread(chat), /reply to Python after rollback/);
  failVerification = false;
  const callsAfterFailedRollback = requests.length;
  const verificationCallsAfterFailedRollback = countVerificationRequests();
  for (const stopCandidate of [false, true]) {
    if (stopCandidate) await dispatch(stopPython);
    const repeated = await run(cutover('rollback')).done;
    assert.notEqual(repeated.status, 0);
    assert.match(repeated.stderr, /lacks durable successful completion/);
    assert.deepEqual(await inspect(), failedReturn);
    assert.equal(await readFile(failedReceipt, 'utf8'), receiptBeforeRollback);
    assert.equal(requests.length, callsAfterFailedRollback);
  }
  const deniedAfterFailedRollback = await run([...pythonGateway, '--runtime', 'python', '--foreground', '--config', configPath]).done;
  assert.match(deniedAfterFailedRollback.stderr, /reserved by an unfinished update/);
  const reservationPath = join(account, '.nanobot', 'updates', 'data-locks', 'maintenance.json');
  const failedReservation = await readFile(reservationPath, 'utf8');
  assert.equal(JSON.parse(failedReservation).job_id, failedReturn.job.id);
  const failedTerminal = await verificationRow(failedReturn.job, 'failed');
  const editFailedTerminal = (action: string) => dispatch(['-c', terminalFixture, database, failedReturn.job.chat_id,
    'cutover:' + failedReturn.job.id, action, JSON.stringify(failedTerminal)]);
  for (const fault of ['wrong-chat', 'wrong-turn', 'partial-answer', 'incomplete']) {
    await editFailedTerminal(fault);
    try {
      const refused = await run(cutover('reverify')).done;
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, fault === 'wrong-turn'
        ? /Reverify found ambiguous verification input or terminal evidence/
        : /Reverify requires a settled failed or cancelled verification/);
      assert.equal(await readFile(reservationPath, 'utf8'), failedReservation);
      assert.deepEqual(await inspect(), failedReturn);
      assert.equal(requests.length, callsAfterFailedRollback);
    } finally {
      await editFailedTerminal('restore');
    }
  }
  const unrelatedPreview = await editHistory('user_preview', 'change');
  try {
    const refused = await run(cutover('reverify')).done;
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /changes to committed history outside the settled verification/);
    assert.equal(await readFile(reservationPath, 'utf8'), failedReservation);
    assert.deepEqual(await inspect(), failedReturn);
    assert.equal(requests.length, callsAfterFailedRollback);
  } finally {
    await editHistory('user_preview', 'restore', unrelatedPreview);
  }
  const failedArchive = join(backupDirectory(failedReturn.job), 'data.zip');
  const failedArchiveSha = createHash('sha256').update(await readFile(failedArchive)).digest('hex');
  await rename(failedArchive, failedArchive + '.fixture');
  try {
    const refused = await run(cutover('reverify')).done;
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /original cutover snapshot is missing/);
    assert.equal(await readFile(reservationPath, 'utf8'), failedReservation);
    assert.deepEqual(await inspect(), failedReturn);
    assert.equal(requests.length, callsAfterFailedRollback);
  } finally {
    await rename(failedArchive + '.fixture', failedArchive);
  }
  const recoveredRollback = JSON.parse(await dispatch(cutover('reverify')));
  assert.equal(recoveredRollback.owner, 'python');
  assert.equal(recoveredRollback.job.id, failedReturn.job.id);
  assert.equal(recoveredRollback.job.phase, 'complete');
  assert.equal(recoveredRollback.job.rollback, true);
  assert.notEqual(recoveredRollback.job.run_id, failedReturn.job.run_id);
  assert.notEqual(recoveredRollback.job.chat_id, failedReturn.job.chat_id);
  assert.notEqual(recoveredRollback.job.verification_id, failedReturn.job.id);
  assert.equal(countVerificationRequests(), verificationCallsAfterFailedRollback + 1);
  assert.deepEqual(await verificationRow(failedReturn.job, 'failed'), failedTerminal);
  await verificationRow(recoveredRollback.job);
  assert.deepEqual(recoveredRollback.job.previous_verifications.map((item: Record<string, string>) => ({
    ...item, history_sha256: item.history_sha256.replace(/^[a-f0-9]{64}$/, 'verified'),
  })), [{ candidate: 'python', run_id: failedReturn.job.run_id, chat_id: failedReturn.job.chat_id,
    turn_id: 'cutover:' + failedReturn.job.id, outcome: 'failed', history_sha256: 'verified' }]);
  assert.equal(await readFile(failedReceipt, 'utf8'), receiptBeforeRollback);
  assert.equal(createHash('sha256').update(await readFile(failedArchive)).digest('hex'), failedArchiveSha);
  assert.equal(JSON.parse(await readFile(reservationPath, 'utf8')), null);
  assert.match(await thread(chat), /reply to Python after rollback/);
  const unnecessary = await run(cutover('reverify')).done;
  assert.notEqual(unnecessary.status, 0);
  assert.equal(countVerificationRequests(), verificationCallsAfterFailedRollback + 1);
  await dispatch(stopPython);

  const beforeIntent = countVerificationRequests();
  const pendingIntent = JSON.parse(await dispatch(cutover('begin', '--target', 'typescript', '--operator-port', String(operator))));
  const intentBackup = await snapshot(pendingIntent.job, 'original Python turn', 'TypeScript follow-up', 'Python after rollback');
  const unsent = await interruptCoordinator('intent');
  assert.equal(unsent.owner, 'python');
  assert.equal(unsent.job.phase, 'activating');
  assert.equal(unsent.job.id, pendingIntent.job.id);
  assert.equal(unsent.job.run_id, pendingIntent.job.run_id);
  assert.ok(unsent.job.chat_id);
  assert.equal(countVerificationRequests(), beforeIntent);
  const refusedIntent = await run(cutover('resume')).done;
  assert.notEqual(refusedIntent.status, 0);
  assert.match(refusedIntent.stderr, /lacks durable successful completion/);
  assert.deepEqual(await inspect(), unsent);
  assert.equal(JSON.parse(await readFile(reservationPath, 'utf8')).job_id, unsent.job.id);
  assert.equal(countVerificationRequests(), beforeIntent);
  const recoveredIntent = JSON.parse(await dispatch(cutover('reverify')));
  assert.equal(recoveredIntent.owner, 'typescript');
  assert.equal(recoveredIntent.job.id, unsent.job.id);
  assert.equal(recoveredIntent.job.phase, 'complete');
  assert.notEqual(recoveredIntent.job.run_id, unsent.job.run_id);
  assert.notEqual(recoveredIntent.job.chat_id, unsent.job.chat_id);
  assert.notEqual(recoveredIntent.job.verification_id, unsent.job.id);
  assert.equal(countVerificationRequests(), beforeIntent + 1);
  assert.equal(recoveredIntent.job.previous_verifications[0].chat_id, unsent.job.chat_id);
  assert.equal(recoveredIntent.job.previous_verifications[0].turn_id, 'cutover:' + unsent.job.id);
  assert.equal(recoveredIntent.job.previous_verifications[0].run_id, unsent.job.run_id);
  assert.equal(recoveredIntent.job.previous_verifications[0].outcome, 'not_admitted');
  await verificationRow(recoveredIntent.job);
  await dispatch(['-c', terminalFixture, database, unsent.job.chat_id, 'cutover:' + unsent.job.id, 'absent']);
  const intentArchive = join(backupDirectory(recoveredIntent.job), 'data.zip');
  assert.equal(createHash('sha256').update(await readFile(intentArchive)).digest('hex'), intentBackup.sha256);
  assert.equal(JSON.parse(await readFile(reservationPath, 'utf8')), null);
  assert.match(await thread(chat), /reply to Python after rollback/);
  assert.match(await thread(chat), /reply to TypeScript follow-up/);
  await expectAttachment(legacyMediaChat, legacyMediaText);
});
