import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Configuration, ConfigObject, MCPServerConfig } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import catalog from './settings-mcp-catalog.json' with { type: 'json' };
import { GatewayReadError } from './reads.ts';
function customRow(name: string, server: MCPServerConfig): ConfigObject {
  if (server.command || server.auth || !server.url || server.type === 'stdio') throw new GatewayReadError(501, 'MCP command/account reads require an unimplemented integration owner');
  const match = /^(https?):\/\/([^/?#]+)([^?#]*)/i.exec(server.url);
  let parsed: URL; try { parsed = new URL(server.url); } catch { throw new GatewayReadError(501, 'unsupported MCP URL projection'); }
  if (!match || parsed.username || parsed.password || /[\x00-\x20\x7f]/.test(server.url) || server.url.length > 4096) throw new GatewayReadError(501, 'unsupported MCP URL projection');
  const summary = match[1].toLowerCase() + '://' + match[2] + match[3], transport = server.type ?? (server.url.replace(/\/+$/, '').endsWith('/sse') ? 'sse' : 'streamableHttp');
  const description = 'Custom MCP server from nanobot config.';
  return { name, display_name: name, category: 'custom', description, docs_url: '', transport, auth: null, use_proxy: server.useProxy, requires: '', note: '', install_supported: true, installed: true, configured: true, available: true, status: 'configured', logo_url: null, brand_color: '#64748B', required_fields: [], connection_summary: summary, enabled_tools: [...server.enabledTools], tool_names: [], source: 'custom', icons: [], manifest: { schema: 'agent-app.v1', id: name, display_name: name, description, category: 'custom', source: 'mcp-custom', brand_color: '#64748B', capabilities: [{ type: 'mcp', transport: server.type ?? 'streamableHttp', url: summary }], install: { supported: true, strategy: 'config', verification: ['config_present', 'dependency_available'] }, remove: { supported: true, strategy: 'config', verification: ['config_absent'] }, trust: { registry: 'user-config', level: 'user', review_status: 'user_managed' } } };
}
function compareNames(a: string, b: string): number { const left = [...a], right = [...b]; for (let index = 0; index < Math.min(left.length, right.length); index++) { const difference = left[index].codePointAt(0)! - right[index].codePointAt(0)!; if (difference) return difference; } return left.length - right.length; }
/** Static configuration only; never discovers commands, accounts or live tools. */
export async function settingsMcpPresets(config: Configuration): Promise<ConfigObject> {
  const servers = config.data.tools.mcpServers, names = Object.keys(servers); if (names.length > 256) throw new GatewayReadError(413, 'MCP read exceeds configured server limit');
  const builtins = new Set(catalog.presets.map(row => row.name));
  if (names.some(name => builtins.has(name))) throw new GatewayReadError(501, 'configured preset MCP reads require an unimplemented integration owner');
  const custom = names.sort(compareNames).map(name => customRow(name, servers[name]));
  const path = join(config.workspacePath, 'plugins');
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new GatewayReadError(501, 'workspace plugin reads require an unimplemented integration owner');
    const entries = await opendir(path); try { if (await entries.read()) throw new GatewayReadError(501, 'workspace plugin reads require an unimplemented integration owner'); } finally { await entries.close(); }
  } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
  const payload: unknown = structuredClone(catalog); if (!object(payload) || !Array.isArray(payload.presets)) throw new Error('invalid MCP metadata catalog');
  return { ...payload, presets: [...payload.presets, ...custom], installed_count: custom.length, proxy_configured: Boolean(config.data.network.proxy) };
}
