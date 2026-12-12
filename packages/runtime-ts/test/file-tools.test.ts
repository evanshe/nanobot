import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ToolRegistry, WorkspaceFiles, createFileTools, buildWorkspaceScope, withWorkspaceScope } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';

test('registered file tools preserve scope, text reads, edits, search and cancellation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-filetools-')), ws = join(directory, 'workspace'), other = join(directory, 'other');
  await Promise.all([mkdir(ws), mkdir(other)]);
  const registry = new ToolRegistry(createFileTools(new WorkspaceFiles({ workspace: ws, allowedDirectory: ws, mediaDirectory: join(directory, 'media'), builtinSkillsDirectory: join(directory, 'builtin') })));
  const signal = new AbortController().signal;
  const call = (name: string, args: ConfigObject) => registry.execute(name, args, signal);
  try {
    assert.equal((await call('write_file', { path: 'sub/a.txt', content: 'first\r\nsecond\r\nsecond\r\n' })).status, 'ok');
    const read = await call('read_file', { path: 'sub/a.txt', offset: 2, limit: 1 });
    assert.equal(read.content, '2| second\n\n(Showing lines 2-2 of 3. Use offset=3 to continue.)');
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const oracle = spawnSync(process.env.NANOBOT_TEST_PYTHON ?? `${root}.venv/bin/python`, ['-c', 'import asyncio,json,sys;from pathlib import Path;from nanobot.agent.tools.filesystem import ReadFileTool,ListDirTool;ws=Path(sys.argv[1]);print(json.dumps([asyncio.run(ReadFileTool(workspace=ws,allowed_dir=ws).execute(path="sub/a.txt",offset=2,limit=1)),asyncio.run(ListDirTool(workspace=ws,allowed_dir=ws).execute(path=".",recursive=True))]))', ws], { cwd: root, env: { ...process.env, PYTHONPATH: root }, encoding: 'utf8' });
    assert.equal(oracle.status, 0, oracle.stderr);
    assert.deepEqual([read.content, (await call('list_dir', { path: '.', recursive: true })).content], JSON.parse(oracle.stdout));
    assert.match(String((await call('edit_file', { path: 'sub/a.txt', old_text: 'second', new_text: 'changed' })).content), /Warning/);
    assert.equal((await call('edit_file', { path: 'sub/a.txt', old_text: 'second', new_text: 'changed', occurrence: 2, expected_replacements: 1 })).status, 'ok');
    assert.equal(await readFile(join(ws, 'sub/a.txt'), 'utf8'), 'first\r\nsecond\r\nchanged\r\n');
    assert.match(String((await call('find_files', { glob: '*.txt' })).content), /sub\/a.txt/);
    assert.equal((await call('grep', { pattern: 'changed' })).content, 'sub/a.txt:3:changed');
    await writeFile(join(other, 'private'), 'private'); await symlink(join(other, 'private'), join(ws, 'escape'));
    for (const [name, args] of [['read_file', { path: '../other/private' }], ['write_file', { path: '../other/private', content: 'denied' }], ['read_file', { path: 'escape' }]] as const) assert.equal((await call(name, args)).status, 'error');
    assert.equal((await call('grep', { pattern: 'private' })).content, 'No matches found.');
    const scope = await buildWorkspaceScope(other, 'restricted', { environment: {} });
    assert.equal((await withWorkspaceScope(scope, () => call('write_file', { path: 'scoped', content: 'scope' }))).status, 'ok');
    assert.equal(await readFile(join(other, 'scoped'), 'utf8'), 'scope');
    assert.equal((await call('write_file', { path: 'invalid', content: 7 })).status, 'error');
    const controller = new AbortController(); controller.abort(new Error('cancel before write'));
    await assert.rejects(registry.execute('write_file', { path: 'cancelled', content: 'denied' }, controller.signal), /cancel before write/);
    await assert.rejects(readFile(join(ws, 'cancelled')), { code: 'ENOENT' });
  } finally { await registry.close(); await rm(directory, { recursive: true, force: true }); }
});

test('structured patch stages all targets, supports dry run and applies ordered edits with Python file parity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-patchtool-')), workspace = join(directory, 'ts'), reference = join(directory, 'python');
  await Promise.all([mkdir(workspace), mkdir(reference)]);
  await Promise.all([writeFile(join(workspace, 'existing'), 'first\r\nsecond\r\n'), writeFile(join(reference, 'existing'), 'first\r\nsecond\r\n')]);
  const registry = new ToolRegistry(createFileTools(new WorkspaceFiles({ workspace, allowedDirectory: workspace, mediaDirectory: join(directory, 'media'), builtinSkillsDirectory: join(directory, 'builtin') })));
  const signal = new AbortController().signal;
  const edits: ConfigObject[] = [{ path: 'existing', action: 'replace', old_text: 'second', new_text: 'changed' }, { path: 'existing', action: 'add', new_text: 'appended' }, { path: 'created/file', action: 'add', new_text: 'synthetic' }];
  try {
    assert.equal((await registry.execute('apply_patch', { edits, dry_run: true }, signal)).status, 'ok');
    assert.equal(await readFile(join(workspace, 'existing'), 'utf8'), 'first\r\nsecond\r\n'); await assert.rejects(readFile(join(workspace, 'created/file')), { code: 'ENOENT' });
    assert.equal((await registry.execute('apply_patch', { edits: [...edits, { path: '../denied', action: 'add', new_text: 'denied' }] }, signal)).status, 'error');
    assert.equal(await readFile(join(workspace, 'existing'), 'utf8'), 'first\r\nsecond\r\n');
    assert.equal((await registry.execute('apply_patch', { edits }, signal)).status, 'ok');
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const python = spawnSync(process.env.NANOBOT_TEST_PYTHON ?? `${root}.venv/bin/python`, ['-c', 'import asyncio,json,sys;from pathlib import Path;from nanobot.agent.tools.apply_patch import ApplyPatchTool;ws=Path(sys.argv[1]);result=asyncio.run(ApplyPatchTool(workspace=ws,allowed_dir=ws).execute(edits=json.load(sys.stdin)));assert not getattr(result,"is_error",False),result', reference], { cwd: root, env: { ...process.env, PYTHONPATH: root }, input: JSON.stringify(edits), encoding: 'utf8' });
    assert.equal(python.status, 0, python.stderr);
    for (const path of ['existing', 'created/file']) assert.deepEqual(await readFile(join(workspace, path)), await readFile(join(reference, path)));
  } finally { await registry.close(); await rm(directory, { recursive: true, force: true }); }
});

test('UTF-8 text pagination preserves BOM, Unicode and Python splitlines behavior', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-text-contract-'));
  const registry = new ToolRegistry(createFileTools(new WorkspaceFiles({ workspace: directory, allowedDirectory: directory, mediaDirectory: join(directory, 'media'), builtinSkillsDirectory: join(directory, 'builtin') })));
  const examples = ['\ufefffirst\r\r\nsecond\u2028third\n', '\ufeff', '🙂'.repeat(100) + '\n北京', '🙂'.repeat(128100)];
  try {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    for (const [index, content] of examples.entries()) {
      const path = `text-${index}`; await writeFile(join(directory, path), content);
      const result = await registry.execute('read_file', { path }, new AbortController().signal);
      const oracle = spawnSync(process.env.NANOBOT_TEST_PYTHON ?? `${root}.venv/bin/python`, ['-c', 'import asyncio,json,sys;from pathlib import Path;from nanobot.agent.tools.filesystem import ReadFileTool;ws=Path(sys.argv[1]);print(json.dumps(asyncio.run(ReadFileTool(workspace=ws,allowed_dir=ws).execute(path=sys.argv[2])),ensure_ascii=False))', directory, path], { cwd: root, env: { ...process.env, PYTHONPATH: root }, encoding: 'utf8' });
      assert.equal(oracle.status, 0, oracle.stderr); assert.equal(result.content, JSON.parse(oracle.stdout));
    }
    const files = new WorkspaceFiles({ workspace: directory, allowedDirectory: directory, mediaDirectory: join(directory, 'media'), builtinSkillsDirectory: join(directory, 'builtin') });
    await assert.rejects(files.listDirectory('.', { recursive: true, ignored: new Set(), limit: 1, maxPaths: 1 }), /path budget/);
  } finally { await registry.close(); await rm(directory, { recursive: true, force: true }); }
});

for (const [content, oldText, expected, status] of [['first\nsecond\n', 'first\n', 'first\nsecond\n', 'error'], ['foo\nfoo\n', 'foo\n', 'foo\nchanged\n', 'ok']] as const) test(`line_hint does not include the line after a matched trailing newline: ${content.split('\n')[0]}`, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-line-hint-')), path = join(directory, 'file.md');
  const registry = new ToolRegistry(createFileTools(new WorkspaceFiles({ workspace: directory, allowedDirectory: directory, mediaDirectory: join(directory, 'media'), builtinSkillsDirectory: join(directory, 'builtin') })));
  try {
    await writeFile(path, content);
    const result = await registry.execute('edit_file', { path: 'file.md', old_text: oldText, new_text: 'changed\n', line_hint: 2 }, new AbortController().signal);
    assert.equal(result.status, status); assert.equal(await readFile(path, 'utf8'), expected);
    await writeFile(path, content); const root = fileURLToPath(new URL('../../../', import.meta.url));
    const python = spawnSync(process.env.NANOBOT_TEST_PYTHON ?? `${root}.venv/bin/python`, ['-c', 'import asyncio,json,sys;from pathlib import Path;from nanobot.agent.tools.filesystem import EditFileTool;ws=Path(sys.argv[1]);result=asyncio.run(EditFileTool(workspace=ws,allowed_dir=ws).execute(path="file.md",old_text=sys.argv[2],new_text="changed\\n",line_hint=2));print(json.dumps({"error":getattr(result,"is_error",False),"text":(ws/"file.md").read_text()}))', directory, oldText], { cwd: root, env: { ...process.env, PYTHONPATH: root }, encoding: 'utf8' });
    assert.equal(python.status, 0, python.stderr); assert.deepEqual(JSON.parse(python.stdout), { error: status === 'error', text: expected });
  } finally { await registry.close(); await rm(directory, { recursive: true, force: true }); }
});

for (const initial of [null, '', ' \r\n']) test(`empty-old-text edit preserves supplied CRLF for initial=${JSON.stringify(initial)}`, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-edit-create-')), path = join(directory, 'file.txt'), content = 'alpha\r\nbeta\r\n';
  const registry = new ToolRegistry(createFileTools(new WorkspaceFiles({ workspace: directory, allowedDirectory: directory, mediaDirectory: join(directory, 'media'), builtinSkillsDirectory: join(directory, 'builtin') })));
  try {
    if (initial !== null) await writeFile(path, initial);
    assert.equal((await registry.execute('edit_file', { path: 'file.txt', old_text: '', new_text: content }, new AbortController().signal)).status, 'ok');
    assert.equal(await readFile(path, 'utf8'), content);
    if (initial === null) await rm(path); else await writeFile(path, initial);
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const python = spawnSync(process.env.NANOBOT_TEST_PYTHON ?? `${root}.venv/bin/python`, ['-c', 'import asyncio,sys;from pathlib import Path;from nanobot.agent.tools.filesystem import EditFileTool;ws=Path(sys.argv[1]);result=asyncio.run(EditFileTool(workspace=ws,allowed_dir=ws).execute(path="file.txt",old_text="",new_text=sys.argv[2]));assert not getattr(result,"is_error",False),result', directory, content], { cwd: root, env: { ...process.env, PYTHONPATH: root }, encoding: 'utf8' });
    assert.equal(python.status, 0, python.stderr); assert.equal(await readFile(path, 'utf8'), content);
  } finally { await registry.close(); await rm(directory, { recursive: true, force: true }); }
});
