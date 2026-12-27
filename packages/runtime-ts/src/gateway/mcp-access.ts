import { object } from '../config/decoder.ts';
import { GatewayIsolationError } from './isolation.ts';

export type McpStdioGrant = Readonly<{ command: string; args: readonly string[]; cwd: string; envKeys: readonly string[] }>;
export type McpGrants = Readonly<Record<string, string | McpStdioGrant>>;
const argvText = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096 && !/[\0\r\n]/u.test(value) && !value.includes('${');
export const mcpEnvironmentKey = (value: unknown): value is string => typeof value === 'string' &&
  /^[A-Z_][A-Z0-9_]{0,127}$/u.test(value) && !/^(?:LD_|DYLD_|PATH$|HOME$|NODE_OPTIONS$|PYTHONPATH$|PYTHONHOME$|BASH_ENV$|ENV$|PLUGIN_)/u.test(value);

export function mcpGrants(value: unknown, synthetic: boolean): McpGrants {
  if (value === undefined) return Object.freeze({});
  if (!object(value) || Object.keys(value).length > 64) throw new GatewayIsolationError('Invalid explicit MCP grants');
  const routes = Object.entries(value).map(([name, endpoint]) => {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(name)) throw new GatewayIsolationError('Invalid explicit MCP grant');
    if (object(endpoint)) {
      const { command, args = [], cwd = '', envKeys = [] } = endpoint;
      if (Object.keys(endpoint).some(key => !['command', 'args', 'cwd', 'envKeys'].includes(key)) ||
          !argvText(command) || !command || !argvText(cwd) || !Array.isArray(args) || args.length > 64 || !args.every(argvText) ||
          !Array.isArray(envKeys) || envKeys.length > 64 || !envKeys.every(mcpEnvironmentKey) || new Set(envKeys).size !== envKeys.length) {
        throw new GatewayIsolationError('Invalid explicit MCP stdio grant');
      }
      return [name, Object.freeze({ command, args: Object.freeze([...args]), cwd, envKeys: Object.freeze([...envKeys]) })];
    }
    if (!argvText(endpoint) || endpoint.length > 2048) throw new GatewayIsolationError('Invalid explicit MCP endpoint');
    let url: URL;
    try { url = new URL(endpoint); } catch { throw new GatewayIsolationError('Invalid explicit MCP endpoint'); }
    const local = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) && Boolean(url.port);
    if (!(local || !synthetic && url.protocol === 'https:') || url.username || url.password || url.hash || url.search) {
      throw new GatewayIsolationError('MCP requires explicit HTTPS or loopback HTTP endpoints');
    }
    return [name, url.href];
  });
  return Object.freeze(Object.fromEntries(routes));
}


export function agentPluginGrants(value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > 64 || new Set(value).size !== value.length ||
      value.some(name => typeof name !== 'string' || name.length > 64 || !/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(name))) {
    throw new GatewayIsolationError('Invalid explicit Agent Plugin grants');
  }
  return Object.freeze([...value] as string[]);
}
