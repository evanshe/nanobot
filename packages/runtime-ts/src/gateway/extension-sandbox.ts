import { constants } from 'node:fs';
import { access, lstat, mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { buildSandboxArgv } from '../execution/sandbox.ts';
import { canonicalStoragePath } from '../session/location.ts';
import type { GatewayPathAuthority } from './path-authority.ts';
import type { GatewayRoots } from './isolation.ts';
import { GatewayReadError } from './reads.ts';

const within = (root: string, path: string) => path === root || path.startsWith(root + sep);
export class GatewayExtensionSandbox {
  readonly #roots: GatewayRoots;
  readonly #paths: GatewayPathAuthority;
  constructor(roots: GatewayRoots, paths: GatewayPathAuthority) {
    this.#roots = roots;
    this.#paths = paths;
  }

  #resolve(candidate: string): string {
    return isAbsolute(candidate) ? candidate : resolve(this.#roots.workspaceRoot, candidate);
  }

  async #executable(command: string, managedCode?: string): Promise<string> {
    const paths = command.includes('/') ? [this.#resolve(command)] : ['/usr/bin', '/bin', '/usr/local/bin', dirname(process.execPath)].map(directory => join(directory, command));
    for (const path of paths) {
      const canonical = await canonicalStoragePath(path);
      if (managedCode && within(managedCode, path) && within(managedCode, canonical)) await this.#paths.storage(canonical);
      else await this.#paths.command(path);
      if (within(this.#roots.workspaceRoot, path) && canonical !== path) throw new GatewayReadError(403, 'Extension executable has an aliased path');
      try {
        await access(canonical, constants.X_OK);
        const info = await lstat(canonical);
        if (info.isFile() && info.nlink === 1) return canonical;
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
    throw new GatewayReadError(404, 'Extension executable is unavailable');
  }

  async available(command: string): Promise<boolean> {
    if (process.platform !== 'linux') return false;
    try { await this.#executable(command); return true; }
    catch (error) { if (error instanceof GatewayReadError) return false; throw error; }
  }

  async command(command: string, args: readonly string[], options: {
    cwd?: string; env?: Record<string, string>; readonlyPackage?: string; dataDirectory?: string; managedCode?: string; bindNode?: boolean;
  } = {}): Promise<{ argv: string[]; cwd: string; environment: NodeJS.ProcessEnv }> {
    if (process.platform !== 'linux') throw new GatewayReadError(501, 'Local extension processes require Linux bwrap confinement');
    const { workspaceRoot, configRoot } = this.#roots, executable = await this.#executable(command, options.managedCode), cwd = this.#resolve(options.cwd || workspaceRoot);
    const data = options.dataDirectory, readOnly = options.readonlyPackage, managedCode = options.managedCode;
    if (managedCode) await this.#paths.storage(join(managedCode, '.sandbox-boundary'));
    await this.#paths.project(workspaceRoot);
    if (readOnly) await this.#paths.read(readOnly);
    if (data) {
      await this.#paths.storage(join(data, '.sandbox-boundary'));
      await mkdir(data, { recursive: true, mode: 0o700 });
      await this.#paths.storage(join(data, '.sandbox-boundary'));
    }
    if (data && within(data, cwd)) {
      await this.#paths.storage(join(cwd, '.sandbox-boundary'));
      await mkdir(cwd, { recursive: true, mode: 0o700 });
    } else {
      await this.#paths.read(cwd);
      if (!within(workspaceRoot, cwd)) throw new GatewayReadError(403, 'Extension working directory is outside its workspace');
    }
    if (!(await lstat(cwd)).isDirectory()) throw new GatewayReadError(400, 'Extension working directory is unavailable');
    const environment = { ...options.env, HOME: workspaceRoot, PATH: (options.bindNode ? dirname(process.execPath) + ':' : '') + '/usr/bin:/bin', LANG: 'C.UTF-8', PYTHONUNBUFFERED: '1' };
    const argv = await buildSandboxArgv([executable, ...args], {
      backend: 'bwrap', isolateNetwork: true, workspace: workspaceRoot, cwd,
      mediaDirectory: join(configRoot, 'media'), environment,
      readOnlyBinds: [executable, ...options.bindNode ? [process.execPath] : [], ...managedCode ? [managedCode] : []], writableBinds: data ? [data] : [], readOnlyPaths: [...readOnly ? [readOnly] : [], ...data && readOnly ? [join(data, 'enabled')] : []],
      excludedReadPaths: [join(workspaceRoot, '.nanobot')],
    });
    return { argv, cwd: workspaceRoot, environment };
  }
}
