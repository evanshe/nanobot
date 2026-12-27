import { isDeepStrictEqual } from 'node:util';
import type { AgentTools } from '../agent/runner.ts';
import type { RuntimeContextBlock } from '../agent/context.ts';
import type { MCPServerConfig } from '../config/types.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { OutboundNetworkPolicy } from '../security/network.ts';
import { connectMcpTools, McpHttpTransport } from '../tools/mcp.ts';
import type { McpListedTool } from '../tools/mcp.ts';
import { ToolRegistry } from '../tools/registry.ts';
import type { McpGrants } from './mcp-access.ts';
import { GatewayReadError } from './reads.ts';

type OwnedServer = {
  config: MCPServerConfig;
  state: 'connecting' | 'connected' | 'failed';
  transport: McpHttpTransport;
  controller: AbortController;
  ready: Promise<void>;
  tools?: McpListedTool[];
};

export class GatewayMcpRuntime {
  readonly #grants: McpGrants;
  readonly #entries = new Map<string, OwnedServer>();
  #closed = false;
  constructor(grants: McpGrants) { this.#grants = grants; }
  hasGrant(name: string): boolean { return Object.hasOwn(this.#grants, name); }

  get connecting(): boolean { return [...this.#entries.values()].some(entry => entry.state === 'connecting'); }

  #authorized(name: string, config: MCPServerConfig): boolean {
    if (!this.hasGrant(name) || config.command || config.type && config.type !== 'streamableHttp' ||
      config.auth || config.useProxy || Object.entries(config.headers).some(([key, value]) =>
        /^(host|connection|transfer-encoding|content-length|proxy-authorization|mcp-session-id|mcp-protocol-version)$/iu.test(key) || value.includes('${'))) return false;
    try { return new URL(config.url).href === this.#grants[name]; } catch { return false; }
  }

  validate(name: string, config: MCPServerConfig): void {
    if (this.hasGrant(name) && !this.#authorized(name, config)) {
      throw new GatewayReadError(403, 'MCP transport is outside the selected profile grant');
    }
  }

  #connect(name: string, config: MCPServerConfig): OwnedServer {
    const url = this.#grants[name], controller = new AbortController();
    const endpoint = new URL(url);
    const policy = new OutboundNetworkPolicy(endpoint.protocol === 'http:' ? { allowedOrigins: [endpoint.origin] } : {});
    const transport = new McpHttpTransport(url, { headers: config.headers, policy, allowLoopback: endpoint.protocol === 'http:', timeoutMs: config.toolTimeout * 1000 });
    const entry: OwnedServer = { config: structuredClone(config), controller, transport, state: 'connecting', ready: Promise.resolve() };
    entry.ready = connectMcpTools(name, transport, AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]))
      .then(tools => { entry.tools = tools; entry.state = 'connected'; }, () => { entry.state = 'failed'; });
    return entry;
  }

  async #dispose(entry: OwnedServer): Promise<void> {
    entry.controller.abort();
    await Promise.allSettled([entry.ready, entry.transport.close()]);
  }

  async apply(configs: Record<string, MCPServerConfig>, reconnect?: string): Promise<void> {
    if (this.#closed) return;
    for (const [name, entry] of this.#entries) {
      const next = Object.hasOwn(configs, name) ? configs[name] : undefined;
      if (next && this.#authorized(name, next) && name !== reconnect &&
          isDeepStrictEqual({ ...entry.config, enabledTools: [] }, { ...next, enabledTools: [] })) {
        entry.config = structuredClone(next);
        continue;
      }
      this.#entries.delete(name);
      await this.#dispose(entry);
    }
    if (this.#closed) return;
    for (const [name, config] of Object.entries(configs)) {
      if (this.#authorized(name, config) && !this.#entries.has(name)) this.#entries.set(name, this.#connect(name, config));
    }
  }

  async test(name: string, config: MCPServerConfig | undefined): Promise<ConfigObject> {
    if (!config || !this.#authorized(name, config)) throw new GatewayReadError(403, 'MCP server is outside the selected profile grant');
    const entry = this.#connect(name, config);
    try {
      await entry.ready;
      const toolNames = entry.tools?.map(tool => tool.name).sort() ?? [];
      const receipt = { tool_count: toolNames.length, tool_names: toolNames, checked_at: new Date().toISOString() };
      return entry.state === 'connected'
        ? { ...receipt, ok: true, message: 'MCP connection succeeded.' }
        : { ...receipt, ok: false, message: 'MCP connection failed.', error: 'connection failed' };
    } finally { await this.#dispose(entry); }
  }

  project(payload: ConfigObject): ConfigObject {
    if (!Array.isArray(payload.presets)) return payload;
    return { ...payload, presets: payload.presets.map(row => {
      if (!object(row) || typeof row.name !== 'string') return row;
      const entry = this.#entries.get(row.name);
      if (!entry) return row;
      const tools = entry.tools?.map(tool => tool.name).sort() ?? [];
      return { ...row, runtime_status: entry.state, available: entry.state === 'connected', tool_names: tools, tool_count: tools.length };
    }) };
  }

  mentions(value: Json | undefined): ConfigObject[] {
    if (!Array.isArray(value) || value.length > 8) throw new GatewayReadError(400, 'Invalid MCP mention list');
    const mentions = new Map<string, ConfigObject>();
    for (const row of value) {
      if (!object(row) || typeof row.name !== 'string' || !this.hasGrant(row.name)) {
        throw new GatewayReadError(403, 'MCP mention is outside the selected profile grant');
      }
      if (this.#entries.get(row.name)?.state !== 'connected') throw new GatewayReadError(409, 'MCP server is not connected');
      mentions.set(row.name, { name: row.name });
    }
    return [...mentions.values()];
  }

  context(mentions: Json | undefined): RuntimeContextBlock | undefined {
    if (!Array.isArray(mentions) || !mentions.length) return;
    const names = mentions.filter(object).map(row => String(row.name)).filter(name => this.hasGrant(name));
    if (names.length) return { source: 'mcp_presets', content: 'Selected MCP servers: ' + names.join(', ') };
  }

  toolsForTurn(base: AgentTools, mentions?: Json): AgentTools {
    const selected = Array.isArray(mentions) && mentions.length ? new Set(mentions.filter(object).map(row => row.name)) : null;
    const keys = new Set(base.definitions.flatMap(row => object(row.function) ? [row.function.name] : []));
    const tools = [], ownedNames = new Set<string>();
    for (const [name, entry] of this.#entries) {
      if (!entry.tools || selected && !selected.has(name)) continue;
      const allowed = new Set(entry.config.enabledTools);
      for (const tool of entry.tools) {
        if (keys.has(tool.name) || ownedNames.has(tool.name) || !allowed.has('*') && !allowed.has(tool.remoteName) && !allowed.has(tool.name)) continue;
        tools.push(tool);
        ownedNames.add(tool.name);
      }
    }
    if (!tools.length) return base;
    const registry = new ToolRegistry(tools);
    return {
      definitions: [...base.definitions, ...registry.definitions],
      validate: (name, args) => (ownedNames.has(name) ? registry : base).validate(name, args),
      execute: (name, args, signal, activity) => (ownedNames.has(name) ? registry : base).execute(name, args, signal, activity),
      concurrencySafe: name => (ownedNames.has(name) ? registry : base).concurrencySafe?.(name) ?? false,
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    await Promise.all(entries.map(entry => this.#dispose(entry)));
  }
}
