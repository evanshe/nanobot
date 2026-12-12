import { access, stat, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isPathWithin, resolvePolicyPath, expandPolicyUser } from '../security/paths.ts';

export class SandboxLauncherError extends Error {
  readonly reason: string;
  constructor(reason: string) { super(reason); this.reason = reason; }
}
export type SandboxBackend = 'bwrap' | 'seatbelt';
export async function resolveSandboxLauncher(backend: SandboxBackend, customPath = '', writableRoots: readonly string[] = []): Promise<string> {
  if (!customPath) {
    const candidates = backend === 'bwrap' ? ['/bin/bwrap', '/usr/bin/bwrap'] : ['/usr/bin/sandbox-exec'];
    for (const candidate of candidates) {
      try { await access(candidate, constants.X_OK); if ((await stat(candidate)).isFile()) return candidate; } catch { /* try next trusted system path */ }
    }
    throw new SandboxLauncherError('launcher_missing');
  }
  if (process.platform === 'win32') throw new SandboxLauncherError('platform_unsupported');
  if (!isAbsolute(customPath)) throw new SandboxLauncherError('path_not_absolute');
  let candidate: string;
  try { candidate = await realpath(customPath); } catch { throw new SandboxLauncherError('path_unavailable'); }
  if (!(await stat(candidate)).isFile()) throw new SandboxLauncherError('not_executable');
  try { await access(candidate, constants.X_OK); } catch { throw new SandboxLauncherError('not_executable'); }
  for (const root of writableRoots) if (isAbsolute(root) && await isPathWithin(candidate, root)) throw new SandboxLauncherError('agent_writable');
  for (let path = candidate; ; path = dirname(path)) {
    const info = await stat(path);
    let writable = false; try { await access(path, constants.W_OK); writable = true; } catch { /* protected */ }
    if (info.uid !== 0 || (info.mode & 0o022) || (process.geteuid?.() !== 0 && writable)) throw new SandboxLauncherError('unprotected_installation');
    if (dirname(path) === path) break;
  }
  return candidate;
}
export interface SandboxOptions {
  backend: SandboxBackend;
  workspace: string;
  cwd: string;
  mediaDirectory: string;
  launcher?: string;
  readOnlyBinds?: readonly string[];
  writableBinds?: readonly string[];
  environment?: NodeJS.ProcessEnv;
}
const quoteShell = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const quoteSbpl = (value: string) => JSON.stringify(value);
function ancestors(paths: readonly string[]): string[] {
  const result = new Set<string>();
  for (const path of paths) for (let parent = dirname(path); ; parent = dirname(parent)) { result.add(parent); if (dirname(parent) === parent) break; }
  return [...result];
}
async function normalizeBinds(paths: readonly string[], workspace: string, environment: NodeJS.ProcessEnv): Promise<string[]> {
  const result = new Set<string>();
  for (const raw of paths) {
    const expanded = await expandPolicyUser(raw.trim().replace(/\$(?:\{([^}]+)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (match, braced, bare) => environment[braced ?? bare] ?? match));
    if (!isAbsolute(expanded)) continue;
    const path = await resolvePolicyPath(expanded);
    if (await isPathWithin(workspace, path)) continue;
    result.add(path);
  }
  return [...result];
}
/** Configured backends fail closed; no unsandboxed fallback is constructed. */
export async function buildSandboxArgv(command: string, options: SandboxOptions): Promise<string[]> {
  if (options.backend !== 'bwrap' && options.backend !== 'seatbelt') throw new TypeError('Unknown sandbox backend');
  if (process.platform !== (options.backend === 'bwrap' ? 'linux' : 'darwin')) throw new SandboxLauncherError('platform_unsupported');
  const ws = await resolvePolicyPath(options.workspace), media = await resolvePolicyPath(options.mediaDirectory), requestedCwd = await resolvePolicyPath(options.cwd);
  const cwd = await isPathWithin(requestedCwd, ws) ? requestedCwd : ws;
  const ro = await normalizeBinds(options.readOnlyBinds ?? [], ws, options.environment ?? process.env);
  const rw = await normalizeBinds(options.writableBinds ?? [], ws, options.environment ?? process.env);
  const executable = await resolveSandboxLauncher(options.backend, options.launcher, [ws, ...rw]);
  if (options.backend === 'bwrap') {
    const optional = ['/bin', '/lib', '/lib64', '/etc/alternatives', '/etc/ssl/certs', '/etc/pki/tls/certs', '/etc/pki/ca-trust', '/etc/crypto-policies', '/etc/resolv.conf', '/etc/ld.so.cache'];
    return [executable, '--unshare-pid', '--new-session', '--die-with-parent', '--setenv', 'HOME', ws, '--ro-bind', '/usr', '/usr',
      ...optional.flatMap(path => ['--ro-bind-try', path, path]), '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', dirname(ws), '--dir', ws, '--bind', ws, ws, '--ro-bind-try', media, media,
      ...ro.flatMap(path => ['--ro-bind-try', path, path]), ...rw.flatMap(path => ['--bind-try', path, path]), '--chdir', cwd, '--', 'sh', '-c', command];
  }
  const systemSubpaths = ['/usr', '/bin', '/sbin', '/dev', '/System', '/Library/Developer/CommandLineTools', '/private/etc/ssl', '/private/var/db/dyld', '/private/var/db/timezone'];
  const systemLiterals = ['/private/etc/hosts', '/private/etc/services', '/private/etc/protocols', '/private/etc/gitconfig', '/etc/gitconfig', '/private/var/run/resolv.conf', '/private/var/select/sh', '/private/var/select/developer_dir', '/private/var/db/xcode_select_link', '/var/select/developer_dir', '/var/db/xcode_select_link'];
  const subpaths = (paths: readonly string[]) => paths.map(path => `(subpath ${quoteSbpl(path)})`).join(' ');
  const literals = (paths: readonly string[]) => paths.map(path => `(literal ${quoteSbpl(path)})`).join(' ');
  const rules = ['(version 1)', '(deny default)', '(allow process*)', '(allow sysctl-read)', '(allow mach*)', '(allow ipc*)', '(allow network*)', '(allow file-read* (literal "/"))', `(allow file-read* ${subpaths(systemSubpaths)})`, `(allow file-read* ${literals(systemLiterals)})`, '(allow file-write* (literal "/dev/null") (literal "/dev/zero"))'];
  if (dirname(ws) !== ws && dirname(ws) !== '/') rules.push(`(deny file-read* file-write* ${subpaths([dirname(ws)])})`);
  rules.push(`(allow file-read-metadata ${literals([...new Set(['/private', ...ancestors([ws, media, ...ro, ...rw, ...systemSubpaths, ...systemLiterals])])])})`);
  rules.push(`(allow file-read* file-write* ${subpaths([ws])})`, `(allow file-read* ${subpaths([media])})`, `(deny file-write* ${subpaths([media])})`);
  for (const path of ro) rules.push(`(allow file-read* ${subpaths([path])})`, `(deny file-write* ${subpaths([path])})`);
  for (const path of rw) rules.push(`(allow file-read* file-write* ${subpaths([path])})`);
  const protectedRoots: string[] = [];
  for (const root of [media, ...ro]) {
    let writable = false; for (const allowed of rw) if (await isPathWithin(root, allowed)) { writable = true; break; }
    if (!writable) protectedRoots.push(root);
  }
  const protectedAncestors = ancestors(protectedRoots);
  if (protectedAncestors.length) rules.push(`(deny file-write-unlink ${literals(protectedAncestors)})`);
  return [executable, '-p', rules.join('\n'), '/usr/bin/env', `HOME=${ws}`, `TMPDIR=${ws}`, 'sh', '-c', `cd ${quoteShell(cwd)} || exit\n${command}`];
}
