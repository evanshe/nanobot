import { object } from '../config/decoder.ts';
import { GatewayIsolationError } from './isolation.ts';

export type McpGrants = Readonly<Record<string, string>>;
export function mcpGrants(value: unknown, synthetic: boolean): McpGrants {
  if (value === undefined) return Object.freeze({});
  if (!object(value) || Object.keys(value).length > 64) throw new GatewayIsolationError('Invalid explicit MCP grants');
  const routes = Object.entries(value).map(([name, endpoint]) => {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(name) || typeof endpoint !== 'string' || endpoint.length > 2048 || endpoint.includes('${')) {
      throw new GatewayIsolationError('Invalid explicit MCP grant');
    }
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
