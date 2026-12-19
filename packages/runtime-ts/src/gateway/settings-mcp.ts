import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Configuration, ConfigObject } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import catalog from './settings-mcp-catalog.json' with { type: 'json' };
import { GatewayReadError } from './reads.ts';
/** Unconfigured immutable catalog only; never discovers commands, accounts or live tools. */
export async function settingsMcpPresets(config: Configuration): Promise<ConfigObject> {
  if (Object.keys(config.data.tools.mcpServers).length) throw new GatewayReadError(501, 'configured MCP reads require an unimplemented integration owner');
  const path = join(config.workspacePath, 'plugins');
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new GatewayReadError(501, 'workspace plugin reads require an unimplemented integration owner');
    const entries = await opendir(path); try { if (await entries.read()) throw new GatewayReadError(501, 'workspace plugin reads require an unimplemented integration owner'); } finally { await entries.close(); }
  } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
  const payload: unknown = structuredClone(catalog); if (!object(payload)) throw new Error('invalid MCP metadata catalog');
  return { ...payload, proxy_configured: Boolean(config.data.network.proxy) };
}
