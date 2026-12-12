import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProcessSupervisor } from '@nanobot/runtime';

const unsupported = process.platform === 'win32' ? 'Windows Job Object port is not enabled' : false;
test('process execution captures bounded output, stdin, exit and spawn failure', { skip: unsupported }, async () => {
  const supervisor = new ProcessSupervisor();
  try {
    const result = await supervisor.run([process.execPath, '-e', 'process.stdin.pipe(process.stdout); process.stderr.write("diagnostic"); process.exitCode=3'], { cwd: tmpdir(), input: 'synthetic' });
    assert.equal(result.stdout.toString(), 'synthetic'); assert.equal(result.stderr.toString(), 'diagnostic'); assert.equal(result.code, 3);
    await assert.rejects(supervisor.run(['/nonexistent/nanobot-synthetic'], { cwd: tmpdir() }), { code: 'ENOENT' });
    await assert.rejects(supervisor.run([process.execPath, '-e', 'setInterval(()=>process.stdout.write("1234567890"),1)'], { cwd: tmpdir(), maxOutputBytes: 15 }), /byte budget/);
    await assert.rejects(supervisor.run([process.execPath, '-e', 'setInterval(()=>{},1000)'], { cwd: tmpdir(), timeoutMs: 30 }), /runtime/);
  } finally { await supervisor.close(); }
});
async function assertStopped(pid: number) {
  // A killed orphan may briefly remain a zombie until the host init reaps it.
  try { const state = await readFile(`/proc/${pid}/stat`, 'utf8'); assert.match(state, /^\d+ \(.*\) Z /); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
async function waitFile(path: string): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt++) {
    try { return Number(await readFile(path, 'utf8')); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('child did not start');
}
test('cancel, root exit and close kill real descendants and drain pipes', { skip: process.platform !== 'linux' ? 'Linux /proc evidence' : false, timeout: 8000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-process-'));
  const supervisor = new ProcessSupervisor();
  const code = 'const {spawn}=require("node:child_process");const fs=require("node:fs");const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit"});fs.writeFileSync(process.argv[1],String(child.pid));';
  try {
    for (const mode of ['abort', 'exit', 'close']) {
      const path = join(directory, mode), controller = new AbortController();
      const work = supervisor.run([process.execPath, '-e', code + (mode === 'exit' ? 'setTimeout(()=>process.exit(0),60)' : 'setInterval(()=>{},1000)'), path], { cwd: directory, signal: controller.signal });
      const pid = await waitFile(path);
      if (mode === 'abort') controller.abort(new Error('synthetic cancellation'));
      if (mode === 'close') await supervisor.close();
      if (mode === 'exit') assert.equal((await work).code, 0);
      else await assert.rejects(work, mode === 'abort' ? /synthetic cancellation/ : /closed/);
      await assertStopped(pid);
    }
    await assert.rejects(supervisor.run([process.execPath], { cwd: directory }), /closed/);
  } finally { await supervisor.close(); await rm(directory, { recursive: true, force: true }); }
});
