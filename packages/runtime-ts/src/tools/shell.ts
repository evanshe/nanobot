import { currentFileExclusions } from '../execution/files.ts';
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { currentToolWorkspace, currentScopeAllowsLoopback } from '../security/workspace.ts';
import { isPathWithin, resolvePolicyPath, expandPolicyUser, WORKSPACE_BOUNDARY_NOTE, WorkspaceBoundaryError } from '../security/paths.ts';
import { OutboundNetworkPolicy } from '../security/network.ts';
import { ProcessSupervisor } from '../execution/processes.ts';
import { buildSandboxArgv } from '../execution/sandbox.ts';
import type { SandboxBackend } from '../execution/sandbox.ts';
import type { RuntimeTool } from './registry.ts';

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const defaults = [String.raw`\brm\s+-[rf]{1,2}\b`, String.raw`\bdel\s+/[fq]\b`, String.raw`\brmdir\s+/s\b`, String.raw`(?:^|[;&|]\s*)format(?!=)\b`, String.raw`\b(mkfs|diskpart)\b`, String.raw`\bdd\s+if=`, String.raw`>\s*/dev/sd`, String.raw`\b(shutdown|reboot|poweroff)\b`, String.raw`:\(\)\s*\{.*\};\s*:`, String.raw`>>?\s*\S*(?:history\.jsonl|\.dream_cursor)`, String.raw`\btee\b[^|;&<>]*(?:history\.jsonl|\.dream_cursor)`, String.raw`\b(?:cp|mv)\b(?:\s+[^\s|;&<>]+)+\s+\S*(?:history\.jsonl|\.dream_cursor)`, String.raw`\bdd\b[^|;&<>]*\bof=\S*(?:history\.jsonl|\.dream_cursor)`, String.raw`\bsed\s+-i[^|;&<>]*(?:history\.jsonl|\.dream_cursor)`];
export function shellSegments(command: string): string[] {
  const result: string[] = []; let current = '', quote: string | null = null, escaped = false, depth = 0;
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (escaped) { current += char; escaped = false; continue; }
    if (char === '\\' && quote !== "'") { current += char; escaped = true; continue; }
    if (quote) { current += char; if (char === quote) quote = null; continue; }
    if (["'", '"', '`'].includes(char)) { quote = char; current += char; continue; }
    if (char === '(') depth++;
    if (char === ')' && depth) depth--;
    if (!depth && ([';', '|', '\n', '\r'].includes(char) || char === '&' && !['<', '>'].includes(command[index - 1]) && command[index + 1] !== '>')) {
      if (char === '&' && command[index + 1] !== '&') current += char;
      if (current.trim()) result.push(current.trim()); current = '';
      if (command[index + 1] === char && ['&', '|'].includes(char)) index++;
    } else current += char;
  }
  if (current.trim()) result.push(current.trim()); return result;
}
function shellTokens(command: string): string[] {
  const result: string[] = []; let current = '', quote: string | null = null, escaped = false;
  for (const char of command) {
    if (escaped) { current += char; escaped = false; continue; }
    if (char === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) { if (char === quote) quote = null; else current += char; continue; }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (/\s|[();<>|&]/u.test(char)) { if (current) result.push(current); current = ''; if (!/\s/u.test(char)) result.push(char); }
    else current += char;
  }
  if (quote || escaped) return [command];
  if (current) result.push(current); return result;
}
export function shellAbsolutePaths(command: string, depth = 0): string[] {
  if (depth >= 64) throw new Error('Nested shell command depth exceeds limit');
  const result = new Set<string>(command.match(/(?<![A-Za-z])(?:[A-Za-z]:[^\s"'|><;]*|\\\\[^\s"'|><;]+(?:\\[^\s"'|><;]+)*)/g) ?? []);
  const tokens = shellTokens(command);
  for (const [tokenIndex, token] of tokens.entries()) {
    for (const match of token.matchAll(/file:\/\/(?:[^/\s"']+)?(\/[^\s"'<>|;&]*)/gi)) {
      let path = match[1].split(/[?#]/)[0];
      try { path = decodeURIComponent(path); } catch { /* keep invalid URI conservative */ }
      result.add(path);
    }
    for (let index = 0; index < token.length; index++) {
      const home = /^~(?:[+-](?:\d+)?|[A-Za-z0-9_.@-]+)?(?=\/|:|$)/.test(token.slice(index));
      if (token[index] !== '/' && !home) continue;
      const prefix = token.slice(0, index), wordPrefix = prefix.slice(Math.max(...[...' \t\r\n<>|;&'].map(char => prefix.lastIndexOf(char))) + 1);
      const assignment = /^(?:[A-Za-z_][A-Za-z0-9_]*|--?[A-Za-z0-9_.-]+)=(?:[^:=\s]*:)*$/.test(wordPrefix);
      const parameterDefault = index >= 2 && token[index - 2] === ':' && '-+?='.includes(token[index - 1]);
      if (!(home ? index === 0 || assignment : index === 0 || ' \t\r\n=({,<>|;&"\''.includes(token[index - 1])) && !parameterDefault) continue;
      if (/[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(wordPrefix) || /^(?:[^/:=\s]+@)?[^/:=\s]+:$/.test(wordPrefix)) continue;
      let end = token.length;
      if (assignment) { const colon = token.indexOf(':', index); if (colon >= 0) end = colon; }
      else if (index > 0) {
        const stops = new Set([..." \t\r\n\"'<>|;&"]);
        if (prefix.split('(').length > prefix.split(')').length) stops.add(')');
        if (prefix.split('{').length > prefix.split('}').length) { stops.add(','); stops.add('}'); }
        end = index; while (end < token.length && !stops.has(token[end])) end++;
      }
      const path = token.slice(index, end); if (path) result.add(path); index = Math.max(index, end - 1);
    }
    if (tokenIndex > 0 && ['-c', '-lc', '--command'].includes(tokens[tokenIndex - 1])) for (const path of shellAbsolutePaths(token, depth + 1)) result.add(path);
  }
  return [...result];
}
export interface ShellToolOptions {
  workspace: string;
  restrictToWorkspace?: boolean;
  mediaDirectory: string;
  sandbox?: SandboxBackend;
  isolateNetwork?: boolean;
  sandboxLauncher?: string;
  readOnlyBinds?: readonly string[];
  writableBinds?: readonly string[];
  allowPatterns?: readonly string[];
  denyPatterns?: readonly string[];
  allowedEnvKeys?: readonly string[];
  environment?: NodeJS.ProcessEnv;
  networkPolicy?: OutboundNetworkPolicy;
  allowLocalServiceAccess?: boolean;
  maxRuntimeSeconds?: number;
  maxRuntimeLimitSeconds?: number;
}
export async function guardShellCommand(command: string, cwd: string, workspace: string, options: ShellToolOptions, signal?: AbortSignal): Promise<void> {
  const lower = command.trim().toLowerCase(), segments = shellSegments(lower), allow = (options.allowPatterns ?? []).map(pattern => new RegExp(`^(?:${pattern})$`));
  const explicitlyAllowed = allow.length && segments.length && segments.every(segment => allow.some(pattern => pattern.test(segment)));
  if (!explicitlyAllowed) {
    if ([...defaults, ...options.denyPatterns ?? []].some(pattern => new RegExp(pattern).test(lower))) throw new Error('Command blocked by deny pattern filter');
    if (allow.length) throw new Error('Command blocked by allowlist filter (not in allowlist)');
  }
  const network = options.networkPolicy ?? new OutboundNetworkPolicy();
  for (const match of command.matchAll(/https?:\/\/[^\s"'`;|<>]+/gi)) await network.resolveTarget(match[0], { signal, allowLoopback: currentScopeAllowsLoopback(Boolean(options.allowLocalServiceAccess)) });
  if (command.includes('../') || command.includes('..\\')) throw new WorkspaceBoundaryError('Command blocked by safety guard (path traversal detected)' + WORKSPACE_BOUNDARY_NOTE);
  const roots = [cwd, workspace, options.mediaDirectory];
  if (options.sandbox) for (const root of [...options.readOnlyBinds ?? [], ...options.writableBinds ?? []]) if (isAbsolute(root) && !await isPathWithin(workspace, root)) roots.push(root);
  for (let path of shellAbsolutePaths(command)) {
    if (['/dev/null', '/dev/zero', '/dev/random', '/dev/urandom', '/dev/stdin', '/dev/stdout', '/dev/stderr'].includes(path) || path.startsWith('/dev/fd/')) continue;
    path = path.replace(/\$(?:\{([^}]+)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (match, braced, bare) => (options.environment ?? process.env)[braced ?? bare] ?? match);
    if (/^~(?:-|[+-]\d+)(?:\/|$)/.test(path)) throw new WorkspaceBoundaryError('Command path is outside working dir' + WORKSPACE_BOUNDARY_NOTE);
    path = path === '~+' ? cwd : path.startsWith('~+/') ? join(cwd, path.slice(3)) : await expandPolicyUser(path);
    path = await resolvePolicyPath(path, { workspace: cwd });
    let allowed = false; for (const root of roots) if (await isPathWithin(path, root)) { allowed = true; break; }
    if (!allowed) throw new WorkspaceBoundaryError('Command path is outside working dir' + WORKSPACE_BOUNDARY_NOTE);
  }
}
async function shellExecutable(shell: string, environment: NodeJS.ProcessEnv): Promise<string> {
  if ((!isAbsolute(shell) && /[/\\]/u.test(shell)) || /[\0\r\n]/u.test(shell) || !['sh', 'bash', 'zsh'].includes(basename(shell))) throw new Error('Unsupported shell; allowed: bash, sh, zsh');
  const candidates = isAbsolute(shell) ? [shell] : (environment.PATH ?? '/bin:/usr/bin').split(delimiter).map(directory => join(directory, shell));
  for (const candidate of candidates) try { await access(candidate, constants.X_OK); if ((await stat(candidate)).isFile()) return candidate; } catch { /* next */ }
  throw new Error(`Shell not found: ${shell}`);
}
export function createShellTool(options: ShellToolOptions): RuntimeTool {
  const supervisor = new ProcessSupervisor();
  const maxRuntimeLimit = options.maxRuntimeLimitSeconds ?? 86400;
  return {
    name: 'exec', description: 'Execute a shell command to completion with bounded runtime and captured output. Configured sandbox failures stop execution.',
    parameters: { type: 'object', properties: { command: { type: 'string', minLength: 1 }, working_dir: { type: 'string' }, timeout: { type: 'integer', minimum: 1, maximum: maxRuntimeLimit }, max_runtime: { type: 'integer', minimum: 1, maximum: maxRuntimeLimit }, shell: { type: 'string' }, login: { type: 'boolean' } }, required: ['command'], additionalProperties: false },
    async execute(args, signal) {
      if (args.timeout !== undefined && args.max_runtime !== undefined) throw new Error('timeout and max_runtime are mutually exclusive');
      const scope = await currentToolWorkspace(options.workspace, { restrictToWorkspace: options.restrictToWorkspace, sandboxRestrictsWorkspace: Boolean(options.sandbox) });
      const workspace = await resolvePolicyPath(scope.projectPath ?? options.workspace), cwd = await resolvePolicyPath((args.working_dir as string | undefined) ?? workspace, { workspace });
      if (scope.restrictToWorkspace && !await isPathWithin(cwd, workspace)) throw new WorkspaceBoundaryError('working_dir is outside the configured workspace' + WORKSPACE_BOUNDARY_NOTE);
      if (scope.restrictToWorkspace) await guardShellCommand(args.command as string, cwd, workspace, options, signal);
      const host = options.environment ?? process.env;
      const environment: NodeJS.ProcessEnv = { HOME: host.HOME ?? '/tmp', LANG: host.LANG ?? 'C.UTF-8', TERM: host.TERM ?? 'dumb', PYTHONUNBUFFERED: '1' };
      for (const key of options.allowedEnvKeys ?? []) if (host[key] !== undefined) environment[key] = host[key];
      const shell = await shellExecutable((args.shell as string | undefined) ?? 'bash', host);
      const launch = [shell, ...args.login && ['bash', 'zsh'].includes(basename(shell)) ? ['-l'] : [], '-c', args.command as string];
      const exclusions = currentFileExclusions();
      if (!options.sandbox && (exclusions.all.length || exclusions.writes.length)) throw new WorkspaceBoundaryError('This session requires process-level file exclusions');
      const argv = options.sandbox ? await buildSandboxArgv(launch.map(quote).join(' '), { backend: options.sandbox, isolateNetwork: options.isolateNetwork, workspace, cwd, mediaDirectory: options.mediaDirectory, launcher: options.sandboxLauncher, readOnlyBinds: options.readOnlyBinds, writableBinds: options.writableBinds, environment: host, excludedReadPaths: exclusions.all, readOnlyPaths: exclusions.writes }) : launch;
      const runtime = (args.max_runtime ?? args.timeout ?? options.maxRuntimeSeconds ?? 3600) as number;
      const result = await supervisor.run(argv, { cwd: options.sandbox ? workspace : cwd, env: environment, signal, ...(runtime ? { timeoutMs: runtime * 1000 } : {}) });
      return { status: result.code === 0 ? 'ok' : 'error', content: `${result.stdout.toString()}${result.stderr.length ? `\nSTDERR:\n${result.stderr}` : ''}\nExit code: ${result.code ?? result.signal}\n` };
    },
    close: () => supervisor.close(),
  };
}
