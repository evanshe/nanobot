import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Configuration, ConfigObject, MCPServerConfig } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import fields from './settings-mcp-fields.json' with { type: 'json' };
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
type Field = { target: string[]; value_prefix: string; env_var: string | null; name: string };
function configuredField(field: Field, server: MCPServerConfig | undefined, environment: Readonly<Record<string, string | undefined>>): boolean {
  const [kind, key] = field.target; let value: string | undefined;
  if (server) {
    if (kind === 'env') value = Object.hasOwn(server.env, key) ? server.env[key] : undefined;
    if (kind === 'header') { const header = Object.hasOwn(server.headers, key) ? server.headers[key] : undefined; value = header?.startsWith(field.value_prefix) ? header.slice(field.value_prefix.length) : header; }
    if (kind === 'url') value = server.url;
    if (kind === 'url_param') value = new URL(server.url).searchParams.getAll(key).find(item => item !== '');
    if (kind === 'arg') { for (let index = 0; index < server.args.length; index++) { const item = server.args[index]; if (item === key && index + 1 < server.args.length) { value = server.args[index + 1]; break; } if (item.startsWith(key + '=')) { value = item.slice(key.length + 1); break; } } }
  }
  return Boolean(value || field.env_var && environment[field.env_var]);
}
function compareNames(a: string, b: string): number { const left = [...a], right = [...b]; for (let index = 0; index < Math.min(left.length, right.length); index++) { const difference = left[index].codePointAt(0)! - right[index].codePointAt(0)!; if (difference) return difference; } return left.length - right.length; }
/** Static configuration only; never discovers commands, accounts or live tools. */
export async function settingsMcpPresets(config: Configuration, environment: Readonly<Record<string, string | undefined>> = {}): Promise<ConfigObject> {
  const servers = config.data.tools.mcpServers, names = Object.keys(servers); if (names.length > 256) throw new GatewayReadError(413, 'MCP read exceeds configured server limit');
  const builtins = new Set(catalog.presets.map(row => row.name));
  const custom = names.filter(name => !builtins.has(name)).sort(compareNames).map(name => customRow(name, servers[name]));
  const path = join(config.workspacePath, 'plugins');
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new GatewayReadError(501, 'workspace plugin reads require an unimplemented integration owner');
    const entries = await opendir(path); try { if (await entries.read()) throw new GatewayReadError(501, 'workspace plugin reads require an unimplemented integration owner'); } finally { await entries.close(); }
  } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
  const payload: unknown = structuredClone(catalog); if (!object(payload) || !Array.isArray(payload.presets)) throw new Error('invalid MCP metadata catalog');
  const definitions: Readonly<Record<string, readonly Field[]>> = fields;
  const rows = payload.presets.map(value => {
    if (!object(value) || typeof value.name !== 'string' || !Array.isArray(value.required_fields)) throw new Error('invalid MCP row');
    const row = value, name = value.name, server = Object.hasOwn(servers, name) ? servers[name] : undefined, safe = server ? customRow(name, server) : undefined, configured = new Map(definitions[name].map(field => [field.name, configuredField(field, server, environment)]));
    row.required_fields = value.required_fields.map(value => { if (!object(value) || typeof value.name !== 'string') throw new Error('invalid MCP field'); return { ...value, configured: configured.get(value.name) ?? false }; });
    if (server) {
      const missing = row.required_fields.some(value => object(value) && value.required === true && value.configured !== true);
      Object.assign(row, { auth: server.auth, use_proxy: server.useProxy, installed: true, configured: !missing, available: !missing, status: missing ? 'missing_credentials' : 'configured', connection_summary: safe!.connection_summary, enabled_tools: [...server.enabledTools] });
    }
    return row;
  });
  return { ...payload, presets: [...rows, ...custom], installed_count: names.length, proxy_configured: Boolean(config.data.network.proxy) };
}
