import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, unlink, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkspaceFiles } from '../src/execution/files.ts';
import { createFileTools } from '../src/tools/files.ts';
import { prepareFileEdits, startFileEdits, endFileEdits, errorFileEdits } from '../src/execution/file-edit-activity.ts';
import type { ConfigObject } from '@nanobot/runtime';
test('complete file-edit start/end/error snapshots match the real source and denied targets expose no activity bytes', { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-edit-snapshots-')), root = fileURLToPath(new URL('../../../', import.meta.url)), workspace = join(directory, 'workspace'); await mkdir(workspace); const path = join(workspace, 'controlled.txt'), outside = join(directory, 'outside.txt'), cases: ConfigObject[] = [{ path, before: null, after: 'created\n' }, { path, before: '', after: '' }, { path, before: 'before\r\n', after: 'after\n' }, { path, before: 'unchanged\n', after: 'unchanged\n' }, { path, before: 'binary', hex: '0061ff', after: 'new text' }, { path, before: 'old', after: 'a'.repeat(2 * 1024 * 1024 + 1) }, { path, before: 'old', after: 'not applied', error: '\u0085synthetic error ' + '😀'.repeat(250) }, { path: outside, before: 'PRIVATE_SNAPSHOT_CANARY', after: 'not authorized' }];
  try {
    const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./execution-file-activity-reference.py', import.meta.url))], { cwd: directory, env: { PATH: '', PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ root: workspace, cases })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const expected = JSON.parse(output), source = createFileTools(new WorkspaceFiles({ workspace, restrictToWorkspace: true, mediaDirectory: join(directory, 'media'), builtinSkillsDirectory: join(directory, 'builtin') })).find(tool => tool.name === 'write_file')!;
    for (const [index, row] of cases.entries()) { const target = String(row.path); if (row.before === null) await unlink(target).catch(error => { if (error.code !== 'ENOENT') throw error; }); else await writeFile(target, typeof row.hex === 'string' ? Buffer.from(row.hex, 'hex') : String(row.before)); const args = { path: target, content: String(row.after) }, signal = new AbortController().signal, trackers = await prepareFileEdits(source, args, 'controlled-call', 'write_file', signal), events = startFileEdits(trackers); if (row.error) events.push(...errorFileEdits(trackers, String(row.error))); else { try { await source.execute(args, signal); } catch { assert.equal(trackers.length, 0); } events.push(...await endFileEdits(trackers, signal)); } assert.deepEqual(events, expected[index], 'case ' + index); if (target === outside) { assert.equal(await readFile(outside, 'utf8'), 'PRIVATE_SNAPSHOT_CANARY'); assert.doesNotMatch(JSON.stringify(events), /PRIVATE_SNAPSHOT_CANARY/); } }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
