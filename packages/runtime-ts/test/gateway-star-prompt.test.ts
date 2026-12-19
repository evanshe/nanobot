import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { GatewayStarPrompt } from '../src/gateway/star-prompt.ts';
import { withNamespaceLock } from '../src/session/files.ts';
type Step = { action: 'completed' | 'claim' | 'dismiss'; turn?: string; now: number };
test('reminder preferences match Python across days/cooldowns, interoperate under file lock and preserve corrupt dismissal', { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-ts-reminder-')), root = fileURLToPath(new URL('../../../', import.meta.url)), nowBase = Date.UTC(2026, 0, 1) / 1000, path = join(directory, 'ts', 'star-prompt.json'); let clock = nowBase;
  const owner = new GatewayStarPrompt(path, { now: () => clock });
  function python(target: string, steps: Step[], ready = false) { const child = spawn(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-star-prompt-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root } }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); const lines = createInterface({ input: child.stdout }), signal = once(lines, 'line'), ended = once(child, 'close'); child.stdin.end(JSON.stringify({ directory: target, steps, signal_ready: ready })); return { signal, result: ended.then(([status]) => { lines.close(); assert.equal(status, 0, errors); return JSON.parse(output.trim().split('\n').at(-1)!); }) }; }
  try {
    const steps: Step[] = [{ action: 'claim', now: nowBase }]; for (let index = 0; index < 10; index++) { steps.push({ action: 'completed', turn: `synthetic:${index}`, now: nowBase + Math.floor(index / 4) * 86400 }); if (index === 0) steps.push({ action: 'completed', turn: 'synthetic:0', now: nowBase }); }
    clock = steps.at(-1)!.now; steps.push({ action: 'claim', now: clock }, { action: 'claim', now: clock }, { action: 'claim', now: clock + 30 * 86400 }, { action: 'claim', now: clock + 60 * 86400 }, { action: 'dismiss', now: clock + 60 * 86400 }, { action: 'claim', now: clock + 90 * 86400 });
    const expected = python(join(directory, 'python'), steps), actual: unknown[] = [];
    for (const step of steps) { clock = step.now; const show = step.action === 'completed' ? await owner.completed(step.turn!) : (await owner.mutate(step.action, {})).show; let state = null; try { state = JSON.parse(await readFile(path, 'utf8')); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } actual.push({ show, state }); }
    assert.deepEqual(actual, await expected.result); assert.equal((JSON.parse(await readFile(path, 'utf8'))).dismissed_forever, true);
    await assert.rejects(owner.mutate('claim', { unexpected: true }), /does not accept parameters/);
    const raceDirectory = join(directory, 'race'); await mkdir(raceDirectory); const racePath = join(raceDirectory, 'star-prompt.json'), seed = { completed_replies: 10, active_days: ['2026-01-01', '2026-01-02', '2026-01-03'], recent_turns: [], shown_count: 0, next_prompt_at: 0, dismissed_forever: false }; await writeFile(racePath, JSON.stringify(seed));
    const a = new GatewayStarPrompt(racePath, { now: () => clock }), b = new GatewayStarPrompt(racePath, { now: () => clock }); let first!: Promise<unknown>, second!: Promise<unknown>, oracle!: ReturnType<typeof python>;
    await withNamespaceLock(racePath + '.lock', async () => { first = a.mutate('claim', {}); second = b.mutate('claim', {}); oracle = python(raceDirectory, [{ action: 'claim', now: clock }], true); await oracle.signal; });
    const outcomes = await Promise.all([first, second, oracle.result]); assert.equal(outcomes.flat().filter(value => (value as { show: boolean }).show).length, 1); assert.equal(JSON.parse(await readFile(racePath, 'utf8')).shown_count, 1); await a.close(); await b.close();
    const corrupt = '{"dismissed_forever":"invalid stored preference"}'; await writeFile(path, corrupt); await assert.rejects(owner.mutate('claim', {}), /invalid saved reminder/); assert.equal(await readFile(path, 'utf8'), corrupt);
    await owner.close(); await assert.rejects(owner.mutate('dismiss', {}), /closing/);
  } finally { await owner.close(); await rm(directory, { recursive: true, force: true }); }
});
