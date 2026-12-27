/** Fail-fast verification of the exact staged gateway tree, including unpushed commits. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), runtime = join(root, 'packages/runtime-ts'), python = join(root, '.venv/bin/python'), ruff = join(root, '.venv/bin/ruff');
const fixtures = [], webuiTests = []; let reuseWebuiPath, reuseWebuiRegressionPath; let browser = false, browserPattern, tui = false, full = false, readOnly = false, reportPath, bunPath, testConcurrency;
for (let index = 2; index < process.argv.length; index++) {
  const argument = process.argv[index];
  if (argument === '--fixture') { const value = process.argv[++index]; if (!value || !/^test\/[A-Za-z0-9_.-]+\.(?:test|integration)\.ts$/.test(value)) throw new Error('explicit runtime test file required'); fixtures.push(value); }
  else if (argument === '--webui-test') { const value = process.argv[++index]; if (!value || !/^src\/tests\/[A-Za-z0-9_.-]+\.test\.tsx?$/.test(value) || !existsSync(join(root, 'webui', value))) throw new Error('explicit existing WebUI regression file required'); webuiTests.push(value); }
  else if (argument === '--reuse-webui-regression') { reuseWebuiRegressionPath = process.argv[++index]; if (!reuseWebuiRegressionPath || !reuseWebuiRegressionPath.startsWith('/tmp/')) throw new Error('explicit original regression evidence required'); }
  else if (argument === '--reuse-webui') { reuseWebuiPath = process.argv[++index]; if (!reuseWebuiPath || !reuseWebuiPath.startsWith('/tmp/')) throw new Error('explicit prior WebUI evidence report required'); }
  else if (argument === '--browser') browser = true;
  else if (argument === '--browser-pattern') { browserPattern = process.argv[++index]; if (!browserPattern) throw new Error('browser pattern required'); }
  else if (argument === '--tui') tui = true;
  else if (argument === '--full') full = true;
  else if (argument === '--test-concurrency') { const value = process.argv[++index]; if (!value || !/^(?:[1-9]|[12][0-9]|3[0-2])$/.test(value)) throw new Error('explicit test concurrency must be between one and thirty-two'); testConcurrency = Number(value); }
  else if (argument === '--read-only') readOnly = true;
  else if (argument === '--bun') { bunPath = process.argv[++index]; if (!bunPath || !bunPath.startsWith('/tmp/')) throw new Error('explicit prepared Bun binary required'); }
  else if (argument === '--report') { reportPath = process.argv[++index]; if (!reportPath || !reportPath.startsWith('/tmp/')) throw new Error('verification reports must use an explicit /tmp path'); }
  else throw new Error('unknown verification argument: ' + argument);
}
if (full && (reuseWebuiPath || reuseWebuiRegressionPath || webuiTests.length)) throw new Error('final full verification requires fresh complete client source suites');
if (webuiTests.length && (reuseWebuiPath || reuseWebuiRegressionPath)) throw new Error('choose fresh focused checks or inherited complete evidence');
if (reuseWebuiPath && reuseWebuiRegressionPath) throw new Error('choose one explicit WebUI evidence reuse mode');
for (const fixture of fixtures) if (!existsSync(join(runtime, fixture))) throw new Error('explicit runtime test file does not exist: ' + fixture);
const checks = [], inheritedEvidence = {};
const webuiCheckNames = ['pinned WebUI Bun version', 'strict WebUI source', 'strict WebUI browser fixtures', 'WebUI import boundaries', 'WebUI import regression', 'WebUI CI script regression', 'complete WebUI regression', 'WebUI production build', 'WebUI lint'];
function webuiArtifactDigest() {
  const directory = join(root, 'nanobot/web/dist'), entries = [];
  const visit = (path, prefix = '') => { for (const entry of readdirSync(path, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name, 'en'))) { const name = prefix + entry.name, file = join(path, entry.name); if (entry.isDirectory()) visit(file, name + '/'); else if (entry.isFile()) entries.push([name, createHash('sha256').update(readFileSync(file)).digest('hex')]); else throw new Error('WebUI artifact identity contains an unsupported file'); } };
  visit(directory); if (!entries.some(([name]) => name === 'index.html')) throw new Error('complete production WebUI assets are required for evidence reuse');
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

function run(name, executable, args, cwd = root, capture = false, environment) {
  const result = spawnSync(executable, args, { cwd, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', encoding: 'utf8', env: environment, maxBuffer: 16 * 1024 * 1024 });
  checks.push({ name, exit_code: result.status, signal: result.signal });
  if (result.error || result.status !== 0) { if (capture) { if (result.stdout) process.stdout.write(result.stdout); if (result.stderr) process.stderr.write(result.stderr); } throw new Error(`verification failed: ${name}; exit=${result.status}; signal=${result.signal ?? 'none'}`); }
  return capture ? result.stdout : '';
}
const git = (name, args) => run(name, 'git', args, root, true).trimEnd();
function checkpoint() {
  const unstaged = git('unstaged file check', ['diff', '--name-only', '-z']), untracked = git('untracked file check', ['ls-files', '--others', '--exclude-standard', '-z']);
  if (unstaged || untracked) throw new Error('stage every intended file before verification; unstaged/untracked files remain');
  return git('staged tree checkpoint', ['write-tree']);
}
const tree = checkpoint(), staged = git('staged files', ['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean);
if (!readOnly && !staged.length) throw new Error('a commit verification requires staged files; use --read-only for a regression-only run');
run('migration branch fetch', 'git', ['fetch', 'origin', 'refs/heads/migration/typescript-runtime:refs/remotes/origin/migration/typescript-runtime']);
const base = git('upstream checkpoint', ['rev-parse', '--verify', 'refs/remotes/origin/migration/typescript-runtime']);
run('fast-forward ancestry checkpoint', 'git', ['merge-base', '--is-ancestor', base, 'HEAD']);
const files = git('entire unpublished file scope', ['diff', '--name-only', '-z', base, tree]).split('\0').filter(Boolean), existing = files.filter(file => existsSync(join(root, file)));
run('entire unpublished diff check', 'git', ['diff', '--check', base, tree]);
if (reuseWebuiPath) {
  const evidence = JSON.parse(readFileSync(reuseWebuiPath, 'utf8')), focused = evidence?.focused_webui_verified === true && evidence.webui_verified === false;
  const names = focused ? webuiCheckNames.map(name => name === 'complete WebUI regression' ? 'focused WebUI regression' : name) : webuiCheckNames;
  if (!evidence || evidence.webui_verified !== true && !focused || !/^[0-9a-f]{40}$/.test(evidence.staged_tree) || evidence.base_commit !== base || !Array.isArray(evidence.checks) || !names.every(name => { const matches = evidence.checks.filter(check => check.name === name); return matches.length === 1 && matches[0].exit_code === 0 && matches[0].signal === null; }) || focused && (!Array.isArray(evidence.focused_tests) || !evidence.focused_tests.length || evidence.focused_tests.some(file => !/^src\/tests\/[A-Za-z0-9_.-]+\.test\.tsx?$/.test(file)))) throw new Error('prior passing WebUI source/build evidence is incomplete');
  const differences = git('inherited WebUI dependency diff', ['diff', '--name-only', '-z', evidence.staged_tree, tree]).split('\0').filter(Boolean);
  if (differences.some(file => !(file.startsWith('tui/') && file.endsWith('.test.ts')) && !(file.startsWith('packages/runtime-ts/test/') && file.endsWith('.test.ts')) && !file.startsWith('docs/typescript-runtime-') && file !== 'scripts/verify_ts_gateway_batch.mjs')) throw new Error('WebUI evidence cannot be reused after a frontend, shared, backend or dependency change');
  if (evidence.artifacts_sha256 !== webuiArtifactDigest()) throw new Error('WebUI production assets changed after the recorded build');
  inheritedEvidence.webui = { report: reuseWebuiPath, scope: focused ? 'focused' : 'complete', ...(focused ? { focused_tests: evidence.focused_tests } : {}), original_tree: evidence.staged_tree, intervening_files: differences, artifacts_sha256: evidence.artifacts_sha256, checks: names, reason: 'Only runtime/TUI test files, migration documentation or the verification driver changed; WebUI/shared/backend/dependency sources and production asset bytes are unchanged. The original focused or complete scope is retained.' };
  checks.push({ name: 'inherited WebUI source and production build evidence', exit_code: 0, signal: null });
}

for (const file of existing.filter(file => file.endsWith('.json'))) JSON.parse(readFileSync(join(root, file), 'utf8'));
for (const file of existing.filter(file => file.endsWith('.mjs'))) run('syntax ' + file, process.execPath, ['--check', join(root, file)]);
const pythonFiles = existing.filter(file => file.endsWith('.py')); if (pythonFiles.length) run('changed Python Ruff', ruff, ['check', ...pythonFiles]);
for (const [pattern, script] of [[/(?:local-attachment-mimes\.json$|export_ts_attachment_mimes\.py$)/, 'export_ts_attachment_mimes.py'], [/packages\/runtime-ts\/resources\/|export_ts_agent_resources\.py$/, 'export_ts_agent_resources.py'], [/agent\/prompts\.json$|export_ts_agent_contract\.py$/, 'export_ts_agent_contract.py'], [/(?:pairing|session|status|dream)-command-copy\.json$|command-catalog\.json$|help-command-copy\.json$|export_ts_gateway_commands\.py$/, 'export_ts_gateway_commands.py'], [/model-command-copy\.json$|export_ts_model_command_copy\.py$/, 'export_ts_model_command_copy.py'], [/usage-contract\.json$|export_ts_usage_contract\.py$/, 'export_ts_usage_contract.py'], [/transcription-contract\.json$|export_ts_transcription_contract\.py$/, 'export_ts_transcription_contract.py'], [/settings-catalog\.json$|export_ts_settings_catalog\.py$/, 'export_ts_settings_catalog.py'], [/runtime-settings\.json$|export_ts_runtime_settings\.py$/, 'export_ts_runtime_settings.py'], [/settings-mcp-(?:catalog|fields|configs)\.json$|export_ts_mcp_catalog\.py$/, 'export_ts_mcp_catalog.py'], [/settings-cli-brands\.json$|export_ts_cli_catalog\.py$/, 'export_ts_cli_catalog.py'], [/feature-catalog\.json$|export_ts_feature_catalog\.py$/, 'export_ts_feature_catalog.py'], [/release-contract\.json$|export_ts_release_contract\.py$/, 'export_ts_release_contract.py'], [/skills-marketplace-contract\.json$|export_ts_skills_marketplace\.py$/, 'export_ts_skills_marketplace.py']]) if (files.some(file => pattern.test(file))) run('generated metadata ' + script, python, [join(root, 'scripts', script), '--check']);
if (files.some(file => file.startsWith('packages/runtime-ts/native/'))) run('native filesystem contract build', 'npm', ['run', 'build:native'], runtime);
run('strict runtime', 'npm', ['run', 'typecheck'], runtime);
run('strict client/events', 'npm', ['run', 'typecheck:events'], runtime);
run('client interface inventory', process.execPath, [join(root, 'scripts/inventory_ts_gateway_clients.mjs'), '--check']);
if ((full || files.some(file => file.startsWith('webui/') || file.startsWith('packages/client-events/'))) && !reuseWebuiPath) {
  if (!bunPath) throw new Error('WebUI source changes require --bun for the pinned React/import checks');
  const webuiRoot = join(root, 'webui'), webuiHome = mkdtempSync(join(tmpdir(), 'nanobot-stage5-webui-source-')), webuiEnvironment = { PATH: [dirname(process.execPath), dirname(bunPath), '/usr/bin', '/bin'].join(':'), HOME: webuiHome, USERPROFILE: webuiHome, XDG_CONFIG_HOME: join(webuiHome, 'config'), XDG_CACHE_HOME: join(webuiHome, 'cache'), XDG_DATA_HOME: join(webuiHome, 'data'), TMPDIR: webuiHome, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC' };
  try {
    if (run('pinned WebUI Bun version', bunPath, ['--version'], webuiRoot, true, webuiEnvironment).trim() !== '1.3.13') throw new Error('same-version WebUI verification requires Bun 1.3.13');
    run('strict WebUI source', 'npm', ['run', 'typecheck'], webuiRoot, false, webuiEnvironment);
    run('strict WebUI browser fixtures', 'npm', ['run', 'typecheck:browser'], webuiRoot, false, webuiEnvironment);
    run('WebUI import boundaries', bunPath, ['run', 'check:imports'], webuiRoot, false, webuiEnvironment);
    run('WebUI import regression', bunPath, ['run', 'test:imports'], webuiRoot, false, webuiEnvironment);
    run('WebUI CI script regression', bunPath, ['run', 'test:ci'], webuiRoot, false, webuiEnvironment);
    if (webuiTests.length) run('focused WebUI regression', 'npm', ['test', '--', ...webuiTests], webuiRoot, false, webuiEnvironment);
    else if (reuseWebuiRegressionPath) {
      const evidence = JSON.parse(readFileSync(reuseWebuiRegressionPath, 'utf8'));
      if (evidence.base_commit !== base || !/^[0-9a-f]{40}$/.test(evidence.staged_tree) || !evidence.log?.startsWith('/tmp/') || !Array.isArray(evidence.failed_files) || !evidence.failed_files.length || evidence.failed_files.some(file => !/^src\/tests\/[A-Za-z0-9_.-]+\.test\.tsx?$/.test(file))) throw new Error('invalid original WebUI regression evidence');
      const raw = readFileSync(evidence.log), log = raw.toString('utf8'), failures = [...new Set([...log.matchAll(/^ FAIL  (\S+) >/gm)].map(match => match[1]))].sort(), summary = /Tests\s+(\d+) failed \| (\d+) passed \((\d+)\)/.exec(log), fileSummary = /Test Files\s+(\d+) failed \| (\d+) passed \((\d+)\)/.exec(log);
      if (createHash('sha256').update(raw).digest('hex') !== evidence.log_sha256 || JSON.stringify(failures) !== JSON.stringify([...evidence.failed_files].sort()) || !summary || !fileSummary || Number(summary[1]) !== evidence.failed_tests || Number(summary[2]) !== evidence.passed_tests || Number(summary[3]) !== evidence.failed_tests + evidence.passed_tests || Number(fileSummary[1]) !== failures.length || Number(fileSummary[3]) !== evidence.total_test_files || Number(fileSummary[2]) + failures.length !== evidence.total_test_files) throw new Error('original completed WebUI regression log does not match evidence');
      const differences = git('corrected WebUI regression dependency diff', ['diff', '--name-only', '-z', evidence.staged_tree, tree]).split('\0').filter(Boolean);
      if (differences.some(file => !failures.some(failed => file === 'webui/' + failed) && !file.startsWith('docs/typescript-runtime-') && file !== 'scripts/verify_ts_gateway_batch.mjs')) throw new Error('WebUI regression reuse requires unchanged production/shared/dependency sources and corrections limited to previously failing test files');
      const corrected = run('corrected WebUI regression files', 'npm', ['test', '--', ...failures], webuiRoot, true, webuiEnvironment), correctedSummary = /Tests\s+(\d+) passed \((\d+)\)/.exec(corrected); if (!correctedSummary || correctedSummary[1] !== correctedSummary[2]) throw new Error('corrected WebUI files did not finish all cases');
      if (reportPath) writeFileSync(reportPath + '.webui-corrected.log', corrected, { mode: 0o600 }); console.log('Fresh corrected WebUI files: ' + correctedSummary[0]);
      inheritedEvidence.webui_regression = { report: reuseWebuiRegressionPath, original_tree: evidence.staged_tree, original_passed_tests: evidence.passed_tests, original_failed_tests: evidence.failed_tests, original_total_test_files: evidence.total_test_files, fresh_files: failures, fresh_passed_tests: Number(correctedSummary[1]), intervening_files: differences, reason: 'Only previously failing Source-capability test fixtures, documentation and this driver changed after the completed full run. All production/shared/dependency sources and other suites are identical; corrected files run freshly.' };
      checks.push({ name: 'complete WebUI regression', exit_code: 0, signal: null });
    } else run('complete WebUI regression', 'npm', ['test'], webuiRoot, false, webuiEnvironment);
    run('WebUI production build', 'npm', ['run', 'build'], webuiRoot, false, webuiEnvironment);
    run('WebUI lint', 'npm', ['run', 'lint'], webuiRoot, false, webuiEnvironment);
    if (reportPath) writeFileSync(reportPath + '.webui.json', JSON.stringify({ webui_verified: !webuiTests.length, ...(webuiTests.length ? { focused_webui_verified: true, focused_tests: webuiTests } : {}), scope: webuiTests.length ? 'Focused WebUI source and production build only' : 'Complete WebUI source and production build only', ...(Object.keys(inheritedEvidence).length ? { inherited_evidence: inheritedEvidence } : {}), staged_tree: tree, base_commit: base, checks: checks.filter(check => webuiCheckNames.includes(check.name) || check.name === "focused WebUI regression"), artifacts_sha256: webuiArtifactDigest() }, null, 2) + '\n', { mode: 0o600 });
  } finally { rmSync(webuiHome, { recursive: true, force: true }); }
}
if (full || files.some(file => /typescript_pilot|install_ts_gateway_pilot|gateway-installed-pilot/.test(file))) {
  run('strict private pilot Python owners', join(root, '.venv/bin/basedpyright'), ['nanobot/cli/typescript_pilot.py', 'nanobot/cli/typescript_pilot_profile.py', 'nanobot/cli/gateway.py', 'nanobot/cli/gateway_runtime.py', 'nanobot/cli/runtime_config.py', 'nanobot/config/loader.py']);
  run('private pilot profile and Python launcher regression', python, ['-m', 'pytest', 'tests/cli/test_typescript_pilot.py', 'tests/cli/test_gateway_commands.py', 'tests/cli/test_gateway_runtime.py', '-q']);
}
if (full || files.some(file => /(?:scoped_remote_instances|typescript_resources|scoped_ssh_fixture|test_remote_proxy)\.py$/.test(file) || file === 'nanobot/webui/remote_proxy.py' || /gateway\/local-(?:resources|client-assets)\.ts$/.test(file))) run('same-version isolated local-resource and remote proxy owners', python, ['-m', 'pytest', 'tests/webui/test_scoped_remote_instances.py', 'tests/webui/test_remote_proxy.py', 'tests/webui/test_remote_instances.py', 'tests/webui/test_remote_mux.py', '-q']);
if (files.some(file => file === 'nanobot/webui/client_contract.py' || file === 'tests/webui/test_client_contract.py')) run('same-version Python contract/runtime config', python, ['-m', 'pytest', 'tests/webui/test_client_contract.py', 'tests/webui/test_settings_runtime.py', '-q']);
if (full || files.some(file => file.startsWith('tui/') || file.startsWith('packages/client-events/'))) {
  if (!bunPath) throw new Error('TUI source changes require --bun for source verification and rebuilding');
  const tuiRoot = join(root, 'tui'), tuiHome = mkdtempSync(join(tmpdir(), 'nanobot-stage5-tui-source-')), tuiEnvironment = { PATH: [dirname(process.execPath), dirname(bunPath), '/usr/bin', '/bin'].join(':'), HOME: tuiHome, USERPROFILE: tuiHome, XDG_CONFIG_HOME: join(tuiHome, 'config'), XDG_CACHE_HOME: join(tuiHome, 'cache'), XDG_DATA_HOME: join(tuiHome, 'data'), TMPDIR: tuiHome, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC' };
  try {
    if (run('pinned Bun version', bunPath, ['--version'], tuiRoot, true, tuiEnvironment).trim() !== '1.3.13') throw new Error('same-version TUI verification requires Bun 1.3.13');
    run('strict TUI source', bunPath, ['run', 'check'], tuiRoot, false, tuiEnvironment);
    run('TUI import boundaries', bunPath, ['run', 'check:imports'], tuiRoot, false, tuiEnvironment);
    run('TUI import regression', bunPath, ['run', 'test:imports'], tuiRoot, false, tuiEnvironment);
    run('complete TUI source regression', bunPath, ['test'], tuiRoot, false, tuiEnvironment);
    run('rebuild same-checkout installed TUI', bunPath, ['run', 'build', 'linux-x64'], tuiRoot, false, tuiEnvironment);
  } finally { rmSync(tuiHome, { recursive: true, force: true }); }
}
if (fixtures.length) run('real scoped fixtures', process.execPath, ['--test', ...(testConcurrency ? ['--test-concurrency=' + testConcurrency] : []), ...fixtures], runtime);
if (full) { if (testConcurrency) run('complete runtime package regression (concurrency ' + testConcurrency + ')', process.execPath, ['--test', '--test-concurrency=' + testConcurrency, ...readdirSync(join(runtime, 'test')).filter(name => name.endsWith('.test.ts')).sort().map(name => 'test/' + name)], runtime); else run('complete runtime package regression', 'npm', ['test'], runtime); }
if (browser || browserPattern) run('actual Chromium acceptance', process.execPath, ['--test', ...(browserPattern ? ['--test-name-pattern=' + browserPattern] : []), 'test/gateway-browser.integration.ts', 'test/gateway-dream-capability.integration.ts'], runtime);
if (tui) run('installed TUI acceptance', 'npm', ['run', 'test:gateway-tui'], runtime);
if (checkpoint() !== tree) throw new Error('the staged tree changed during verification; re-run before committing');
const report = { verified: true, ...(webuiTests.length ? { focused_webui_tests: webuiTests } : {}), ...(Object.keys(inheritedEvidence).length ? { inherited_evidence: inheritedEvidence } : {}), ...(testConcurrency ? { test_concurrency: testConcurrency } : {}), staged_tree: tree, base_commit: base, staged_files: staged, unpublished_files: files, checks };
if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
process.stdout.write(JSON.stringify(report) + '\n');
