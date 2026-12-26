import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConfigObject } from '@nanobot/runtime';
import { GatewayConfiguration } from '../src/gateway/configuration.ts';
import { GatewaySettings } from '../src/gateway/settings.ts';
import { cliCommandTokens } from '../src/gateway/cli-package-metadata.ts';
const root = fileURLToPath(new URL('../../../', import.meta.url));
test('actual installed dependency observations admit source-faithful pip and command package metadata without importing or executing packages', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-cli-package-')), workspace = join(directory, 'workspace'), path = join(directory, 'config.json'), cache = join(directory, 'cli-apps'), modules = join(directory, 'modules'), bin = join(directory, 'bin'), marker = join(directory, 'MUST_NOT_EXECUTE'); for (const value of [workspace, cache, modules, bin]) await mkdir(value); await writeFile(path, JSON.stringify({ agents: { defaults: { workspace } } }));
  const python = join(root, '.venv/bin/python'), entries: ConfigObject[] = [{ name: 'declared', package_manager: 'pip', pip_package: 'synthetic-declared[extra]' }, { name: 'quoted', install_cmd: 'pip install "synthetic-package==1.2"' }, { name: 'module', install_cmd: 'python3 -m pip install "synthetic-pkg[extra]"' }, { name: 'interpreter', install_cmd: `"${python}" -m pip install synthetic-owned` }, { name: 'uninstall', package_manager: 'pip', uninstall_cmd: 'python -m pip uninstall -y first second' }, { name: 'git-fallback', package_manager: 'pip', install_cmd: 'pip install git+https://synthetic.invalid/repo', entry_point: 'cli-anything-synthetic' }, { name: 'named_fallback', package_manager: 'pip' }, { name: 'shell-pip', install_cmd: 'pip install "synthetic|blocked"' }, { name: 'invalid-quote', install_cmd: "pip install 'unfinished" }, { name: 'wrong-python', install_cmd: '/synthetic/other/python -m pip install different' }, { name: 'brew', package_manager: 'brew', uninstall_cmd: 'brew uninstall --force "synthetic formula"' }, { name: 'uv', package_manager: 'uv', uninstall_cmd: 'uv tool uninstall synthetic-uv' }, { name: 'brew-wrong', package_manager: 'brew', uninstall_cmd: 'other remove synthetic' }, { name: 'uv-blocked', package_manager: 'uv', uninstall_cmd: 'uv tool uninstall synthetic; forbidden' }, { name: 'unknown-command', install_cmd: 'curl https://synthetic.invalid/install | sh' }];
  const commands = ['', ' ', 'pip install ""', 'pip install "a\\$b"', 'pip install "a\\\\b"', 'pip install "a\\\"b"', "pip install 'a\\b'", 'pip install a\\ b', 'pip install a\\\nb', 'pip install a\u0085b', '# literal', 'a""b', 'a\\', '"unfinished', ...entries.map(entry => String(entry.install_cmd || entry.uninstall_cmd || ''))]; let compared = 0;
  try {
    for (const name of ['harness', 'public', 'extensions']) await writeFile(join(cache, name + '_registry_cache.json'), JSON.stringify({ _cached_at: Date.now() / 1000 + 3600, data: { clis: name === 'harness' ? entries : [] } }));
    for (const support of ['observed', 'pip-module', 'uv-command']) {
      if (support === 'pip-module') { await mkdir(join(modules, 'pip')); await writeFile(join(modules, 'pip/__init__.py'), `from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text('imported')\n`); }
      if (support === 'uv-command') { await rm(join(modules, 'pip'), { recursive: true }); await writeFile(join(bin, 'uv'), `#!/bin/sh\nprintf executed > '${marker}'\n`); await chmod(join(bin, 'uv'), 0o700); }
      for (const installedOnly of [false, true]) {
        await writeFile(join(cache, 'installed.json'), JSON.stringify({ apps: installedOnly ? { declared: { strategy: 'pip', pip_distribution: 'SYNTHETIC_IGNORED_SAVED_DISTRIBUTION' }, npm: { strategy: 'npm' }, brew: { strategy: 'brew' }, uv: { strategy: 'uv' } } : {} }));
        const environment = { HOME: directory, PATH: bin + ':/usr/bin:/bin', PYTHONPATH: modules + ':' + root }, child = spawn(python, [fileURLToPath(new URL('./gateway-cli-package-reference.py', import.meta.url))], { cwd: directory, env: environment }); let output = '', errors = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; }); child.stdin.end(JSON.stringify({ path, installed_only: installedOnly, commands })); const [status] = await once(child, 'close'); assert.equal(status, 0, errors); const expected = JSON.parse(output), settings = await GatewaySettings.create(new GatewayConfiguration(path, { home: directory, userHome: directory, env: { PATH: environment.PATH }, timezone: 'UTC' }), { version: expected.installation.version, installation: expected.installation });
        try { assert.deepEqual(await settings.cliApps(new URLSearchParams(installedOnly ? 'installed_only=1' : '')), expected.payload); assert.deepEqual(commands.map(cliCommandTokens), expected.tokens); if (support === 'pip-module') assert.equal(expected.installation.pip_available, true); if (support === 'uv-command') assert.equal(expected.installation.uv_available, true); assert.doesNotMatch(JSON.stringify(expected.payload), /SYNTHETIC_IGNORED/); await assert.rejects(access(marker)); compared++; } finally { await settings.drain(); }
      }
    }
    assert.equal((await readFile(path, 'utf8')).includes('SYNTHETIC_IGNORED'), false); t.diagnostic(`${compared} complete Python CLI catalogue/installed payloads across actual pip-module/uv-command availability; ${commands.length} exact shlex cases per payload; import and execution canaries untouched`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
