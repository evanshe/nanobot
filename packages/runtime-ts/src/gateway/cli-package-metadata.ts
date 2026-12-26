import { createHash } from 'node:crypto';
import type { ConfigObject } from '../config/decoder.ts';
import type { GatewayInstallation } from './installation.ts';
import { stripPythonWhitespace } from '../python-text.ts';
export const hasCliShellMeta = (command: string): boolean => ['|', '&&', '||', ';', '$(', '`', '>', '<'].some(value => command.includes(value));
/** shlex.split(comments=False, posix=True), for metadata only; never executes its output. */
export function cliCommandTokens(command: string): string[] | null {
  const result: string[] = []; let value = '', quote = '', started = false;
  for (let index = 0; index < command.length; index++) { const char = command[index];
    if (char === '\\' && quote !== "'") { const next = command[++index]; if (next === undefined) return null; if (quote && next !== quote && next !== '\\') value += '\\'; value += next; started = true; continue; }
    if (quote) { if (char === quote) quote = ''; else value += char; started = true; continue; }
    if (char === '"' || char === "'") { quote = char; started = true; continue; }
    if (' \t\r\n'.includes(char)) { if (started) result.push(value); value = ''; started = false; } else { value += char; started = true; }
  }
  if (quote) return null; if (started) result.push(value); return result;
}
function pipOffset(tokens: readonly string[], action: string, installation?: GatewayInstallation): number | null {
  if (tokens.length >= 3 && tokens[0] === 'pip' && tokens[1] === action) return 2;
  if (tokens.length >= 5 && tokens[1] === '-m' && tokens[2] === 'pip' && tokens[3] === action && (['python', 'python3'].includes(tokens[0]) || installation && createHash('sha256').update(tokens[0]).digest('hex') === installation.python_executable_sha256)) return 4;
  return null;
}
export function cliPipInstall(command: string, installation?: GatewayInstallation): boolean { const tokens = cliCommandTokens(command); return tokens !== null && pipOffset(tokens, 'install', installation) !== null; }
/** Reflect the existing manager's package reference without testing, importing or invoking that package. */
export function cliPackageReference(name: string, entry: ConfigObject, strategy: string, installedView: boolean, installation?: GatewayInstallation): ConfigObject | null {
  if (['bundled', 'unsupported'].includes(strategy)) return null; let packageName = '';
  if (strategy === 'npm' && !installedView) packageName = stripPythonWhitespace(String(entry.npm_package || ''));
  if (['brew', 'uv'].includes(strategy) && !installedView) { const command = String(entry.uninstall_cmd || ''), tokens = !hasCliShellMeta(command) ? cliCommandTokens(command) : null; if (tokens?.length && tokens[0] === strategy) packageName = tokens.at(-1)!; }
  if (strategy === 'pip' && installation && (installation.pip_available || installation.uv_available)) {
    if (!installedView) { const command = String(entry.uninstall_cmd || ''), tokens = !hasCliShellMeta(command) ? cliCommandTokens(command) : null, offset = tokens ? pipOffset(tokens, 'uninstall', installation) : null, packages = tokens && offset !== null ? tokens.slice(offset).filter(value => !['-y', '--yes'].includes(value)) : []; if (packages.length && !packages.some(value => value.startsWith('-'))) packageName = packages.at(-1)!;
      packageName ||= stripPythonWhitespace(String(entry.pip_package || ''));
      if (!packageName) { const tokens = cliCommandTokens(String(entry.install_cmd || '')) ?? [], offset = tokens[0] === 'pip' && tokens[1] === 'install' ? 2 : tokens.length >= 5 && tokens.slice(1, 4).join(' ') === '-m pip install' ? 4 : tokens.length, packages = tokens.slice(offset).filter(value => !value.startsWith('-')); if (packages.length === 1 && !packages[0].startsWith('git+')) packageName = packages[0]; }
    }
    if (!packageName) { const entryPoint = String(entry.entry_point || ''); packageName = entryPoint.startsWith('cli-anything-') ? entryPoint : 'cli-anything-' + name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replaceAll('_', '-').replace(/^-+|-+$/g, ''); }
  }
  return { manager: strategy, ...(packageName ? { name: packageName } : {}) };
}
