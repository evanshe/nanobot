import { randomUUID } from 'node:crypto';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import type { Configuration } from '../config/index.ts';
import { currentToolWorkspace } from '../security/workspace.ts';
import { OutboundNetworkPolicy } from '../security/network.ts';
import { ProcessSupervisor } from '../execution/processes.ts';
import { buildSandboxArgv } from '../execution/sandbox.ts';
import { createShellTool } from '../tools/shell.ts';
import type { RuntimeTool } from '../tools/registry.ts';
import type { GatewayPathAuthority } from './path-authority.ts';
import { GatewayIsolationError, validateGatewayIsolation } from './isolation.ts';
import type { GatewayRoots } from './isolation.ts';
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
/** Linux pilot composition; a configured launcher must prove the real filesystem boundary. */
export async function createGatewayScopedShell(config: Configuration, roots: GatewayRoots, source: GatewayRoots, paths: GatewayPathAuthority, privatePilot = false): Promise<RuntimeTool> {
  const options = config.data.tools.exec;
  if (process.platform !== 'linux' || options.sandbox !== 'bwrap') throw new GatewayIsolationError('scoped shell requires verified Linux bwrap confinement');
  for (const path of options.sandboxRoBinds) await paths.read(path);
  for (const path of options.sandboxRwBinds) await paths.write(path);
  const prepend = options.pathPrepend.split(delimiter).filter(Boolean), append = options.pathAppend.split(delimiter).filter(Boolean);
  for (const path of [...prepend, ...append]) { if (!isAbsolute(path) || /[$~\0]/u.test(path)) throw new GatewayIsolationError('scoped shell PATH requires explicit approved directories'); if (!['/usr/bin', '/bin', '/usr/local/bin'].includes(path)) await paths.project(path); }
  const environment = Object.freeze({ HOME: roots.workspaceRoot, PATH: [...prepend, '/usr/bin', '/bin', ...append].join(delimiter), LANG: 'C.UTF-8', TERM: 'dumb', PYTHONUNBUFFERED: '1' }), media = join(roots.configRoot, 'media'), nonce = randomUUID(), marker = join(roots.workspaceRoot, '.nanobot-sandbox-' + nonce), supervisor = new ProcessSupervisor(), canaries = [join(roots.configRoot, '.sandbox-config-' + nonce), join(roots.stateRoot, '.sandbox-state-' + nonce)], created: string[] = [];
  try {
    for (const path of canaries) { await paths.storage(path); await writeFile(path, nonce, { flag: 'wx', mode: 0o600 }); created.push(path); }
    const hidden = [...Object.values(source), ...canaries], command = [...hidden.map(path => `test ! -e ${quote(path)}`), `printf %s ${quote(nonce)} > ${quote(marker)}`, `printf %s ${quote(nonce)}`].join(' && '), argv = await buildSandboxArgv(command, { backend: 'bwrap', isolateNetwork: privatePilot, workspace: roots.workspaceRoot, cwd: roots.workspaceRoot, mediaDirectory: media, launcher: options.sandboxLauncher, readOnlyBinds: options.sandboxRoBinds, writableBinds: options.sandboxRwBinds, environment });
    const result = await supervisor.run(argv, { cwd: roots.workspaceRoot, env: environment, timeoutMs: 5000, maxOutputBytes: 4096 });
    if (result.code !== 0 || result.stdout.toString() !== nonce || await readFile(marker, 'utf8') !== nonce) throw new GatewayIsolationError('scoped shell sandbox did not establish the isolated pilot boundary');
  } finally { await supervisor.close(); await Promise.all([...created, marker].map(path => unlink(path).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }))); }
  const shell = createShellTool({ workspace: roots.workspaceRoot, mediaDirectory: media, restrictToWorkspace: config.data.tools.restrictToWorkspace, sandbox: 'bwrap', isolateNetwork: privatePilot, sandboxLauncher: options.sandboxLauncher, readOnlyBinds: options.sandboxRoBinds, writableBinds: options.sandboxRwBinds, allowPatterns: options.allowPatterns, denyPatterns: options.denyPatterns, allowedEnvKeys: [...new Set([...options.allowedEnvKeys, 'PATH'])], environment, networkPolicy: new OutboundNetworkPolicy({ allowedCidrs: config.data.tools.ssrfWhitelist }), allowLocalServiceAccess: config.data.tools.webuiAllowLocalServiceAccess, maxRuntimeSeconds: options.maxRuntime, maxRuntimeLimitSeconds: options.maxRuntimeLimit });
  return { ...shell, async execute(args, signal) { const scope = await currentToolWorkspace(roots.workspaceRoot); const project = scope.projectPath ?? roots.workspaceRoot; await paths.project(project); await validateGatewayIsolation(source, { ...roots, workspaceRoot: project }); signal.throwIfAborted(); return shell.execute(args, signal); } };
}
