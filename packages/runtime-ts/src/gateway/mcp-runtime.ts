import { isDeepStrictEqual } from 'node:util';
import type { AgentTools } from '../agent/runner.ts';
import type { RuntimeContextBlock } from '../agent/context.ts';
import type { MCPServerConfig } from '../config/types.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { OutboundNetworkPolicy } from '../security/network.ts';
import { connectMcpTools, McpHttpTransport, McpStdioTransport } from '../tools/mcp.ts';
import { McpLegacySseTransport } from '../tools/mcp-legacy-sse.ts';
import { ProviderProxy } from '../provider/proxy.ts';
import type { McpListedTool, McpTransport } from '../tools/mcp.ts';
import { ToolRegistry } from '../tools/registry.ts';
import type { McpGrants } from './mcp-access.ts';
import type { GatewayExtensionSandbox } from './extension-sandbox.ts';
import type { GatewayMcpOAuth, McpOAuthGrant } from './mcp-oauth.ts';
import { GatewayReadError } from './reads.ts';

export type PluginMcpEndpoint = { plugin: string; settings: MCPServerConfig; root: string; data: string; activation: string };
type OwnedServer = {
  config: MCPServerConfig;
  plugin?: PluginMcpEndpoint;
  state: 'connecting' | 'connected' | 'failed';
  transport?: McpTransport;
  controller: AbortController;
  ready: Promise<void>;
  tools?: McpListedTool[];
};

export class GatewayMcpRuntime {
  readonly #grants: McpGrants;
  readonly #sandbox: GatewayExtensionSandbox;
  #plugins: Record<string, PluginMcpEndpoint> = {};
  readonly #entries = new Map<string, OwnedServer>();
  readonly #proxy?: ProviderProxy;
  readonly oauth?: GatewayMcpOAuth;
  readonly #oauthGrants: Readonly<Record<string, McpOAuthGrant>>;

  #closed = false;
  constructor(grants: McpGrants, sandbox: GatewayExtensionSandbox, proxy?: string, oauth?: GatewayMcpOAuth, oauthGrants: Readonly<Record<string, McpOAuthGrant>> = {}) {
    this.#grants = grants; this.#sandbox = sandbox; this.oauth = oauth; this.#oauthGrants = oauthGrants;
    this.#proxy = proxy ? new ProviderProxy(proxy) : undefined;
  }
  get proxyAvailable(): boolean { return Boolean(this.#proxy); }
  hasGrant(name: string): boolean { return Object.hasOwn(this.#grants, name); }

  get connecting(): boolean { return [...this.#entries.values()].some(entry => entry.state === 'connecting'); }

  #authorized(name: string, config: MCPServerConfig): boolean {
    if (!this.hasGrant(name) || Boolean(config.auth) !== Object.hasOwn(this.#oauthGrants, name)) return false;
    if (config.auth && (!this.oauth || Object.keys(config.headers).some(key => /^authorization$/iu.test(key)))) return false;
    const grant = this.#grants[name];
    if (typeof grant !== 'string') {
      return !config.useProxy && (!config.type || config.type === 'stdio') && !config.url && config.command === grant.command &&
        config.cwd === grant.cwd && isDeepStrictEqual(config.args, grant.args) &&
        Object.entries(config.env).every(([key, value]) => grant.envKeys.includes(key) && !value.includes('${'));
    }
    if (config.command || config.useProxy && !this.#proxy || config.type && !['sse', 'streamableHttp'].includes(config.type) || Object.entries(config.headers).some(([key, value]) =>
        /^(host|connection|transfer-encoding|content-length|proxy-authorization|mcp-session-id|mcp-protocol-version)$/iu.test(key) || value.includes('${'))) return false;
    try { return new URL(config.url).href === grant; } catch { return false; }
  }

  validate(name: string, config: MCPServerConfig): void {
    if (this.hasGrant(name) && !this.#authorized(name, config)) {
      throw new GatewayReadError(403, 'MCP transport is outside the selected profile grant');
    }
  }

  async #openTransport(name: string, config: MCPServerConfig, plugin?: PluginMcpEndpoint): Promise<McpTransport> {
    const timeoutMs = config.toolTimeout * 1000;
    if (config.command) {
      const process = await this.#sandbox.command(config.command, config.args, { cwd: config.cwd, env: config.env, readonlyPackage: plugin?.root, dataDirectory: plugin?.data });
      return new McpStdioTransport(process.argv, { cwd: process.cwd, environment: process.environment, timeoutMs });
    }
    const url = this.#grants[name] as string, endpoint = new URL(url);
    const allowLoopback = endpoint.protocol === 'http:';
    const policy = new OutboundNetworkPolicy(allowLoopback ? { allowedOrigins: [endpoint.origin] } : {});
    const proxy = config.useProxy ? this.#proxy : undefined;
    const agent = proxy ? (target: URL) => proxy.agent(target.protocol) : undefined;
    const authorization = config.auth ? (signal?: AbortSignal) => this.oauth!.authorization(name, config.url, this.#oauthGrants[name], signal, agent) : undefined;
    const options = { headers: config.headers, policy, allowLoopback, timeoutMs, agent, authorization };
    return config.type === 'sse' || !config.type && endpoint.pathname.replace(/\/+$/u, '').endsWith('/sse')
      ? new McpLegacySseTransport(url, options) : new McpHttpTransport(url, options);
  }

  oauthAllowed(name: string): boolean { return Boolean(this.oauth && Object.hasOwn(this.#oauthGrants, name)); }

  startOAuth(name: string, config: MCPServerConfig, redirect: string): Promise<ConfigObject> {
    if (!this.oauth || !config.auth || !this.#authorized(name, config)) throw new GatewayReadError(403, 'MCP OAuth is outside the selected profile grant');
    const proxy = config.useProxy ? this.#proxy : undefined;
    return this.oauth.start(name, config.url, redirect, this.#oauthGrants[name], proxy ? target => proxy.agent(target.protocol) : undefined);
  }

  async resetOAuth(name: string): Promise<void> {
    const entry = this.#entries.get(name);
    this.#entries.delete(name);
    if (entry) await this.#dispose(entry);
    await this.oauth!.revoke([name]);
  }

  async activateOAuth(name: string, configs: Record<string, MCPServerConfig>): Promise<boolean> {
    await this.apply(configs, name);
    const entry = this.#entries.get(name);
    await entry?.ready;
    return entry?.state === 'connected';
  }

  #connect(name: string, config: MCPServerConfig, plugin?: PluginMcpEndpoint): OwnedServer {
    const controller = new AbortController();
    const entry: OwnedServer = { config: structuredClone(config), plugin, controller, state: 'connecting', ready: Promise.resolve() };
    entry.ready = (async () => {
      try {
        const transport = entry.transport = await this.#openTransport(name, config, plugin);
        if (controller.signal.aborted) { await transport.close(); return; }
        const ended = () => { entry.state = 'failed'; entry.tools = undefined; };
        transport.ended?.addEventListener('abort', ended, { once: true });
        const tools = await connectMcpTools(name, transport, AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]));
        if (transport.ended?.aborted || controller.signal.aborted) { ended(); return; }
        entry.tools = tools;
        entry.state = 'connected';
      } catch { entry.state = 'failed'; }
    })();
    return entry;
  }

  async #dispose(entry: OwnedServer): Promise<void> {
    entry.controller.abort();
    await Promise.allSettled([entry.ready, entry.transport?.close()]);
  }

  async apply(configs: Record<string, MCPServerConfig>, reconnect?: string, plugins?: Record<string, PluginMcpEndpoint>): Promise<void> {
    if (this.#closed) return;
    if (plugins) this.#plugins = plugins;
    const next = new Map<string, { settings: MCPServerConfig; plugin?: PluginMcpEndpoint }>();
    for (const [name, plugin] of Object.entries(this.#plugins)) if (!Object.hasOwn(configs, name)) next.set(name, { settings: structuredClone(plugin.settings), plugin });
    for (const [name, settings] of Object.entries(configs)) if (this.#authorized(name, settings)) next.set(name, { settings: structuredClone(settings) });
    const closing: Promise<void>[] = [];
    for (const [name, entry] of this.#entries) {
      const candidate = next.get(name);
      if (candidate && name !== reconnect && entry.plugin?.activation === candidate.plugin?.activation &&
          isDeepStrictEqual({ ...entry.config, enabledTools: [] }, { ...candidate.settings, enabledTools: [] })) {
        entry.config = structuredClone(candidate.settings);
        next.delete(name);
        continue;
      }
      this.#entries.delete(name);
      closing.push(this.#dispose(entry));
    }
    await Promise.all(closing);
    if (this.#closed) return;
    for (const [name, { settings, plugin }] of next) this.#entries.set(name, this.#connect(name, settings, plugin));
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
    if (this.proxyAvailable) payload = { ...payload, proxy_configured: true };
    if (!Array.isArray(payload.presets)) return payload;
    return { ...payload, presets: payload.presets.map(row => {
      if (!object(row) || typeof row.name !== 'string') return row;
      const entries = this.#selectedEntries(row.name);
      if (!entries.length) return row;
      const tools = entries.flatMap(entry => entry.tools?.map(tool => tool.name) ?? []).sort();
      const state = entries.some(entry => entry.state === 'connected') ? 'connected' :
        entries.some(entry => entry.state === 'connecting') ? 'connecting' : 'failed';
      return { ...row, runtime_status: state, available: state === 'connected', tool_names: tools, tool_count: tools.length };
    }) };
  }

  #selectedEntries(name: string): OwnedServer[] {
    const explicit = this.#entries.get(name);
    if (explicit && !explicit.plugin) return [explicit];
    return [...this.#entries.values()].filter(entry => entry.plugin?.plugin === name);
  }

  mentions(value: Json | undefined): ConfigObject[] {
    if (!Array.isArray(value) || value.length > 8) throw new GatewayReadError(400, 'Invalid MCP mention list');
    const mentions = new Map<string, ConfigObject>();
    for (const row of value) {
      if (!object(row) || typeof row.name !== 'string' || !this.hasGrant(row.name) && !this.#selectedEntries(row.name).length) {
        throw new GatewayReadError(403, 'MCP mention is outside the selected profile grant');
      }
      if (!this.#selectedEntries(row.name).some(entry => entry.state === 'connected')) throw new GatewayReadError(409, 'MCP server is not connected');
      mentions.set(row.name, { name: row.name });
    }
    return [...mentions.values()];
  }

  context(mentions: Json | undefined): RuntimeContextBlock | undefined {
    if (!Array.isArray(mentions) || !mentions.length) return;
    const names = mentions.filter(object).map(row => String(row.name)).filter(name => this.#selectedEntries(name).length);
    if (names.length) return { source: 'mcp_presets', content: 'Selected MCP servers: ' + names.join(', ') };
  }

  toolsForTurn(base: AgentTools, mentions?: Json): AgentTools {
    const selected = Array.isArray(mentions) && mentions.length ? new Set(mentions.filter(object).map(row => row.name)) : null;
    const keys = new Set(base.definitions.flatMap(row => object(row.function) ? [row.function.name] : []));
    const tools = [], ownedNames = new Set<string>();
    for (const [name, entry] of this.#entries) {
      if (!entry.tools || selected && !selected.has(entry.plugin?.plugin ?? name)) continue;
      const allowed = new Set(entry.config.enabledTools);
      for (const tool of entry.tools) {
        if (keys.has(tool.name) || ownedNames.has(tool.name) || !allowed.has('*') && !allowed.has(tool.name) && (tool.feature !== 'tool' || !allowed.has(tool.remoteName))) continue;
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
    try { await Promise.all(entries.map(entry => this.#dispose(entry))); } finally { await this.oauth?.close(); this.#proxy?.close(); }
  }
}
