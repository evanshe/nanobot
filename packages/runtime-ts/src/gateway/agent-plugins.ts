import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, unlink } from 'node:fs/promises';
import type { SkillDocument } from '../agent/skills.ts';
import type { Configuration } from '../config/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { atomicPrivateWrite } from '../session/files.ts';
import { discoverWorkspacePlugins, pluginPackageUnavailable } from './settings-mcp-local.ts';
import type { McpReadAuthority } from './settings-mcp-local.ts';
import type { GatewayMcpRuntime, PluginMcpEndpoint } from './mcp-runtime.ts';
import { GatewayReadError } from './reads.ts';

export class GatewayAgentPlugins {
  readonly #grants: readonly string[];
  readonly #authority: McpReadAuthority;
  readonly #mcp: GatewayMcpRuntime;
  #skills: SkillDocument[] = [];
  constructor(grants: readonly string[], authority: McpReadAuthority, mcp: GatewayMcpRuntime) {
    this.#grants = grants;
    this.#authority = authority;
    this.#mcp = mcp;
  }

  skills(): readonly SkillDocument[] { return this.#skills; }

  async refresh(config: Configuration): Promise<void> {
    const configured = config.data.tools.mcpServers;
    const plugins = await discoverWorkspacePlugins(config, new Set(Object.keys(configured)), this.#authority)
      .catch(error => { if (!pluginPackageUnavailable(error)) throw error; return []; });
    const live: Record<string, PluginMcpEndpoint> = Object.create(null);
    this.#skills = [];
    for (const plugin of plugins) {
      const name = String(plugin.row.name);
      if (plugin.row.enabled !== true || !this.#grants.includes(name.slice('plugin-'.length))) continue;
      this.#skills.push(...plugin.skills);
      for (const [server, settings] of Object.entries(plugin.servers)) if (!Object.hasOwn(configured, server)) {
        live[server] = { plugin: name, settings, root: plugin.root, data: plugin.data, activation: plugin.activation! };
      }
    }
    await this.#mcp.apply(configured, undefined, live);
  }

  async #disable(marker: string): Promise<void> {
    await this.#authority.storage?.(marker);
    await unlink(marker).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
  }

  async setEnabled(config: Configuration, name: string, enable: boolean): Promise<ConfigObject> {
    const id = name.startsWith('plugin-') ? name.slice('plugin-'.length) : '';
    if (!this.#grants.includes(id)) throw new GatewayReadError(403, 'Agent Plugin is outside the selected profile grant');
    const packages = await discoverWorkspacePlugins(config, new Set(Object.keys(config.data.tools.mcpServers)), this.#authority, [id])
      .catch(error => { if (enable || !pluginPackageUnavailable(error)) throw error; return []; });
    const plugin = packages.find(plugin => plugin.row.name === name);
    if (!plugin) {
      if (enable || id.startsWith('cli-app-')) throw new GatewayReadError(404, 'Agent Plugin is unavailable');
      const workspaceId = createHash('sha256').update(config.workspacePath).digest('hex').slice(0, 12);
      await this.#disable(join(config.runtimeDataDir, 'plugin-data', workspaceId, id, 'enabled'));
      await this.refresh(config);
      return { ok: true, message: 'Agent Plugin disabled.' };
    }
    if (plugin.row.managed_by_cli) throw new GatewayReadError(403, 'This plugin belongs to its CLI app manager');
    await this.#authority.storage?.(plugin.marker);
    if (enable) {
      if (!plugin.activation) throw new GatewayReadError(409, 'Agent Plugin changed before activation');
      await mkdir(plugin.data, { mode: 0o700, recursive: true });
      await this.#authority.storage?.(plugin.marker);
      await atomicPrivateWrite(plugin.marker, plugin.activation);
    } else {
      await this.#disable(plugin.marker);
    }
    await this.refresh(config);
    return { ok: true, message: String(plugin.row.display_name) + (enable ? ' enabled.' : ' disabled.') };
  }
}
