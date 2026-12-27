import { createHash } from 'node:crypto';
import { lstat, stat, readdir, unlink } from 'node:fs/promises';
import { join, relative, isAbsolute, delimiter, resolve } from 'node:path';
import type { Configuration, ConfigObject } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import { decode } from '../config/decoder.ts';
import { readInstanceBytes, readInstanceJson, readScopedLocalBytes } from './settings-local-json.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { atomicPrivateWrite } from '../session/files.ts';
import { GatewayReadError } from './reads.ts';
import type { MCPServerConfig } from '../config/types.ts';
import type { SkillDocument } from '../agent/skills.ts';
import { mcpEnvironmentKey } from './mcp-access.ts';
export type McpReadAuthority = { command?: (path: string) => Promise<void>; read?: (path: string) => Promise<void>; storage?: (path: string) => Promise<void> };
const text = (value: unknown) => typeof value === 'string' ? stripPythonWhitespace(value) : '';
export const binaryNames = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
function pythonPathOrder(a: string, b: string): number { const left = a.split('/'), right = b.split('/'); for (let index = 0; index < Math.min(left.length, right.length); index++) { const difference = binaryNames(left[index], right[index]); if (difference) return difference; } return left.length - right.length; }
export async function mcpCredentials(config: Configuration, authority: McpReadAuthority): Promise<ConfigObject> { await authority.storage?.(join(config.runtimeDataDir, 'auth', 'mcp.json')); const bytes = await readInstanceBytes(config, ['auth', 'mcp.json']); if (!bytes) return {}; try { const value: unknown = JSON.parse(bytes.toString()); return object(value) && object(value.servers) ? value.servers : {}; } catch { return {}; } }
export function mcpHasCredentials(credentials: ConfigObject, name: string, url: string): boolean { const value = Object.hasOwn(credentials, name) ? credentials[name] : undefined; return object(value) && value.server_fingerprint === createHash('sha256').update(url.trim()).digest('hex') && object(value.tokens) && typeof value.tokens.access_token === 'string' && !!value.tokens.access_token; }
export async function mcpCommandAvailable(command: string, config: Configuration, environment: Readonly<Record<string, string | undefined>>, authority: McpReadAuthority): Promise<boolean> {
  if (!command) return false; const search = environment.PATH ?? '', candidates = command.includes('/') || command.includes('\\') ? [isAbsolute(command) ? command : join(config.workspacePath, command)] : search.split(delimiter).filter(path => path && isAbsolute(path)).map(path => join(path, command));
  // Explicit paths retain the pilot read ceiling; bare names only probe the supplied installation PATH.
  for (const path of candidates) { if (authority.command) await authority.command(path); else await authority.read?.(path); try { const info = await stat(path); if (info.isFile() && info.nlink === 1) return true; } catch (error) { if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; } }
  return false;
}
async function workspaceBytes(config: Configuration, parts: string[], authority: McpReadAuthority, maximum = 1024 * 1024): Promise<Buffer | undefined> { await authority.read?.(join(config.workspacePath, ...parts)); return readScopedLocalBytes(config.workspacePath, parts, maximum); }
async function workspaceObject(config: Configuration, parts: string[], authority: McpReadAuthority): Promise<ConfigObject | undefined> { const bytes = await workspaceBytes(config, parts, authority); if (!bytes) return; try { const value: unknown = JSON.parse(bytes.toString()); return object(value) ? value : undefined; } catch { return; } }
async function directory(path: string): Promise<boolean> { try { const info = await lstat(path); return info.isDirectory() && !info.isSymbolicLink(); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }
export type WorkspacePlugin = {
  row: ConfigObject; root: string; data: string; marker: string; activation: string | undefined;
  servers: Record<string, MCPServerConfig>; skills: SkillDocument[];
};

export async function packageFingerprint(config: Configuration, base: string[], authority: McpReadAuthority): Promise<{ fingerprint: string; skills: SkillDocument[] }> {
  const entries: { path: string; directory: boolean }[] = [];
  let total = 0;
  const walk = async (parts: string[]) => {
    for (const child of await readdir(join(config.workspacePath, ...parts))) {
      const item = [...parts, child], full = join(config.workspacePath, ...item);
      await authority.read?.(full);
      const info = await lstat(full);
      if (info.isSymbolicLink() || !info.isDirectory() && !info.isFile() || info.isFile() && info.nlink > 1) {
        throw new GatewayReadError(403, 'plugin package has unsupported shared identity');
      }
      entries.push({ path: item.slice(base.length).join('/'), directory: info.isDirectory() });
      if (entries.length > 2048 || (total += info.isFile() ? info.size : 0) > 8 * 1024 * 1024) throw new GatewayReadError(413, 'plugin package fingerprint exceeds read limit');
      if (info.isDirectory()) await walk(item);
    }
  };
  await walk(base);
  const digest = createHash('sha256'), skills: SkillDocument[] = [];
  for (const item of entries.sort((left, right) => pythonPathOrder(left.path, right.path))) {
    const parts = [...base, ...item.path.split('/')];
    digest.update(item.path);
    digest.update(item.directory ? '\0dir\0' : '\0file\0');
    if (!item.directory) {
      const contents = await workspaceBytes(config, parts, authority, 8 * 1024 * 1024);
      if (!contents) throw new GatewayReadError(409, 'plugin package changed while reading');
      digest.update(contents);
      const skill = /^skills\/([A-Za-z0-9_-]+)\/SKILL\.md$/u.exec(item.path);
      if (skill) skills.push({ name: skill[1], path: join(config.workspacePath, ...parts), source: 'plugin', content: contents.toString() });
    }
    digest.update('\0');
  }
  return { fingerprint: digest.digest('hex'), skills };
}

export function pluginPackageUnavailable(error: unknown): boolean {
  return error instanceof GatewayReadError || ['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException)?.code ?? '');
}

export async function discoverWorkspacePlugins(config: Configuration, configured: ReadonlySet<string>, authority: McpReadAuthority, grants: readonly string[] = []): Promise<WorkspacePlugin[]> {
  const root = join(config.workspacePath, 'plugins'); await authority.read?.(root); if (!await directory(root)) { try { if ((await lstat(root)).isSymbolicLink()) throw new GatewayReadError(403, 'plugin root links are not allowed'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } return []; }
  const savedApps = await readInstanceJson(config, ['cli-apps', 'installed.json']), installedApps = savedApps ? object(savedApps.apps) ? savedApps.apps : savedApps : {}, owners = new Map(Object.keys(installedApps).map(name => ['cli-app-' + (name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').replaceAll('_', '-') || 'app'), name]));
  const candidates = (await readdir(root)).sort(binaryNames); if (candidates.length > 256) throw new GatewayReadError(413, 'plugin metadata exceeds package limit'); const rows = new Map<string, WorkspacePlugin | null>();
  for (const candidate of candidates) {
    try {
      const base = ['plugins', candidate], path = join(root, candidate); if (!await directory(path)) continue;
      const manifest = await workspaceObject(config, [...base, 'plugin.json'], authority), name = typeof manifest?.name === 'string' ? manifest.name : ''; if (!manifest || manifest.$schema !== 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json' || name.length > 64 || !/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(name)) continue;
      if (rows.has(name)) { rows.set(name, null); continue; }
      const extension = object(manifest.extensions) && object(manifest.extensions['dev.nanobot']) ? manifest.extensions['dev.nanobot'] : {};
      const permissions = Array.isArray(extension.permissions) ? extension.permissions.filter(item => typeof item === 'string' && item.trim()).map(item => String(item).trim()) : [];
      const mcp = await workspaceObject(config, [...base, 'mcp.json'], authority), servers: string[] = [];
      const workspaceId = createHash('sha256').update(config.workspacePath).digest('hex').slice(0, 12);
      const dataPath = join(config.runtimeDataDir, 'plugin-data', workspaceId, name);
      const tools = new Map<string, MCPServerConfig>();
      if (mcp?.$schema === 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json' && Object.keys(mcp).every(key => ['$schema', 'mcpServers'].includes(key)) && object(mcp.mcpServers)) for (const [key, value] of Object.entries(mcp.mcpServers)) {
        if (!key || [...key].length > 128 || /[\x00-\x1f]/.test(key) || !object(value) || Object.keys(value).some(key => !['type', 'command', 'args', 'env', 'cwd'].includes(key))) continue;
        try {
          const parsed = decode(value, { $ref: '#/$defs/MCPServerConfig' }) as MCPServerConfig, command = parsed.command;
          if (parsed.type !== 'stdio' || !command || ['PLUGIN_ROOT', 'PLUGIN_DATA'].some(key => Object.hasOwn(parsed.env, key))) continue;
          let executable = command, cwd = path;
          if (command.startsWith('./')) {
            executable = join(path, command.slice(2));
            const inside = relative(path, executable);
            if (inside.startsWith('..') || isAbsolute(inside) || !await workspaceBytes(config, [...base, ...command.slice(2).split('/')], authority)) continue;
          } else if (/[\s/\\]/u.test(command)) continue;
          if (value.cwd !== undefined) {
            if (typeof value.cwd !== 'string') continue;
            let parent: string, suffix: string;
            if (value.cwd.startsWith('./')) { parent = path; suffix = value.cwd.slice(2); }
            else if (value.cwd === '${PLUGIN_ROOT}' || value.cwd.startsWith('${PLUGIN_ROOT}/')) { parent = path; suffix = value.cwd.slice('${PLUGIN_ROOT}'.length).replace(/^\/+/, ''); }
            else if (value.cwd === '${PLUGIN_DATA}' || value.cwd.startsWith('${PLUGIN_DATA}/')) { parent = dataPath; suffix = value.cwd.slice('${PLUGIN_DATA}'.length).replace(/^\/+/, ''); }
            else continue;
            cwd = resolve(parent, suffix);
            const inside = relative(parent, cwd);
            if (inside === '..' || inside.startsWith('../') || isAbsolute(inside) || parent === path && !await directory(cwd)) continue;
          }
          servers.push(key);
          if (Object.keys(parsed.env).every(mcpEnvironmentKey)) {
            const expand = (value: string) => value.replaceAll('${PLUGIN_ROOT}', path).replaceAll('${PLUGIN_DATA}', dataPath);
            tools.set(key, { ...parsed, command: executable, cwd, args: parsed.args.map(expand),
              env: { ...Object.fromEntries(Object.entries(parsed.env).map(([key, value]) => [key, expand(value)])), PLUGIN_ROOT: path, PLUGIN_DATA: dataPath, PYTHONDONTWRITEBYTECODE: '1' },
            });
          }
        } catch (error) { if (error instanceof GatewayReadError) throw error; }
      }
      servers.sort(binaryNames); let logo: string | null = null; if (typeof extension.logo === 'string' && extension.logo.startsWith('./')) { const segments = extension.logo.slice(2).split('/'); if (segments.every(part => part && part !== '.' && part !== '..')) { const bytes = await workspaceBytes(config, [...base, ...segments], authority, 256 * 1024); if (bytes) { const suffix = segments.at(-1)!.split('.').at(-1)!.toLowerCase(), mime = ['jpg', 'jpeg'].includes(suffix) && bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ? 'jpeg' : suffix === 'png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'png' : suffix === 'webp' && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP' ? 'webp' : null; if (mime) logo = `data:image/${mime};base64,${bytes.toString('base64')}`; } } }
      const markerParts = ['plugin-data', workspaceId, name, 'enabled'], markerPath = join(dataPath, 'enabled');
      await authority.storage?.(markerPath);
      const marker = await readInstanceBytes(config, markerParts);
      let enabled = false, activation: string | undefined, skills: SkillDocument[] = [];
      if (marker || grants.includes(name)) {
        try {
          const snapshot = await packageFingerprint(config, base, authority);
          activation = JSON.stringify({ fingerprint: snapshot.fingerprint, root: path });
          enabled = marker?.toString() === activation || marker?.toString() === path;
          if (enabled) skills = snapshot.skills;
        } catch (error) { if (!pluginPackageUnavailable(error)) throw error; }
        if (activation && marker?.toString() === path) {
          await authority.storage?.(markerPath);
          await atomicPrivateWrite(markerPath, activation);
        } else if (marker && !enabled) {
          await authority.storage?.(markerPath);
          await unlink(markerPath).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
        }
      }
      const execution = Object.fromEntries([...tools].map(([key, value]) => [servers.length === 1 ? name : name + '--' + key, value]));
      rows.set(name, { root: path, data: dataPath, marker: markerPath, activation, servers: execution, skills, row: { name: 'plugin-' + name, mcp_server_names: servers.map(key => servers.length === 1 ? name : `${name}--${key}`).filter(key => !configured.has(key)), display_name: text(extension.displayName) || name, category: text(extension.category) || 'Plugin', description: text(manifest.description) || 'Agent Plugin', docs_url: text(manifest.repository), transport: 'stdio', requires: permissions.join(', '), note: '', install_supported: false, installed: true, configured: true, enabled, available: enabled, status: enabled ? 'enabled' : 'disabled', logo_url: logo, brand_color: typeof extension.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(extension.accentColor) ? extension.accentColor : null, required_fields: [], connection_summary: servers.join(', '), source: 'agent-plugin', managed_by_cli: owners.get(candidate) ?? null, icons: [] } });
    } catch (error) { if (!pluginPackageUnavailable(error)) throw error; }
  }
  return [...rows.values()].filter((row): row is WorkspacePlugin => row !== null);
}


export async function mcpPluginRows(config: Configuration, configured: ReadonlySet<string>, authority: McpReadAuthority): Promise<ConfigObject[]> {
  return (await discoverWorkspacePlugins(config, configured, authority)).map(plugin => plugin.row);
}
