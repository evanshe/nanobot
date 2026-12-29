import { channelConnectGrants, channelGrants } from './channel-access.ts';
import { cliGrants } from './cli-access.ts';
import type { CliGrantRegistry } from './cli-access.ts';
import type { ChannelGrants } from './channel-access.ts';
import { agentPluginGrants, mcpGrants, mcpOAuthGrants } from './mcp-access.ts';
import type { McpGrants } from './mcp-access.ts';
import type { McpOAuthGrant } from './mcp-oauth.ts';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { canonicalStoragePath, matchesOpenedStoragePath } from '../session/location.ts';
import { openedStoragePath, sessionFiles } from '../session/files.ts';
import { validateGatewayIsolation, GatewayIsolationError } from './isolation.ts';
import type { GatewayRoots } from './isolation.ts';
import { GatewayLocalClientAssets } from './local-client-assets.ts';
import { providerProxyAddress } from '../provider/proxy.ts';
import { oauthAccess } from './oauth-contract.ts';
import type { OAuthAccess } from './oauth-contract.ts';
import { gatewayInstallation } from './installation.ts';
import type { GatewayInstallation } from './installation.ts';
export type PilotServices = Readonly<{ providers: readonly { providerBase: string; apiKey: string }[]; httpOrigins: readonly string[]; oauthProviders: readonly OAuthAccess[]; providerProxy?: string; dream?: boolean; cron?: boolean; triggers?: boolean; subagents?: boolean; channels: ChannelGrants; channelProxy?: string; channelConnect: readonly string[]; channelDelivery?: boolean; mcp: McpGrants; mcpProxy?: string; mcpOAuth: Readonly<Record<string, McpOAuthGrant>>; agentPlugins: readonly string[]; cliApps: CliGrantRegistry }>;
async function privateJson(path: string, maximumBytes = 2 * 1024 * 1024): Promise<ConfigObject> {
  if (await canonicalStoragePath(path) !== path) throw new GatewayIsolationError('private pilot metadata has an alias');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { const info = await file.stat(); if (!info.isFile() || info.nlink !== 1 || (process.platform !== 'linux' && !matchesOpenedStoragePath(path, await openedStoragePath(file.fd))) || process.getuid && (info.uid !== process.getuid() || info.mode & 0o077) || info.size > maximumBytes) throw new GatewayIsolationError('private pilot metadata has unsupported identity'); const raw: unknown = JSON.parse(await file.readFile('utf8')); if (!object(raw)) throw new GatewayIsolationError('invalid private pilot metadata'); return raw; } finally { await file.close(); }
}
function roots(raw: unknown): GatewayRoots {
  if (!object(raw) || Object.keys(raw).length !== 3 || !['configRoot', 'stateRoot', 'workspaceRoot'].every(name => typeof raw[name] === 'string' && isAbsolute(raw[name] as string))) throw new GatewayIsolationError('explicit pilot roots required');
  return { configRoot: raw.configRoot as string, stateRoot: raw.stateRoot as string, workspaceRoot: raw.workspaceRoot as string };
}
function endpoint(raw: unknown, originOnly = false): string {
  if (typeof raw !== 'string') throw new GatewayIsolationError('explicit pilot service URL required'); let url: URL; try { url = new URL(raw); } catch { throw new GatewayIsolationError('invalid pilot service URL'); }
  if (url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol) || url.protocol === 'http:' && !['127.0.0.1', '[::1]'].includes(url.hostname) || originOnly && url.pathname !== '/') throw new GatewayIsolationError('pilot services require HTTPS or explicit loopback HTTP, without credentials or query');
  return originOnly ? url.origin : url.href.replace(/\/$/u, '');
}
async function wheelInstallation(root: string, launch: unknown): Promise<ConfigObject> {
  if (!object(launch) || typeof launch.python !== 'string' || !object(launch.assets)) throw new GatewayIsolationError('a verified wheel launch is required');
  const manifestPath = join(root, 'manifest.json');
  if (await canonicalStoragePath(manifestPath) !== manifestPath) throw new GatewayIsolationError('wheel runtime manifest alias');
  const file = await open(manifestPath, 'r');
  let record: unknown;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new GatewayIsolationError('wheel runtime manifest has unsupported identity');
    record = JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
  if (!object(record) || record.schema_version !== 1 || typeof record.version !== 'string' || 'v' + record.node_version !== process.version || record.target !== process.platform + '-' + process.arch || !object(record.files)) throw new GatewayIsolationError('wheel runtime package identity mismatch');
  const binary = await open(process.execPath, 'r');
  try {
    const hash = createHash('sha256');
    for await (const bytes of binary.createReadStream({ autoClose: false })) hash.update(bytes);
    if (hash.digest('hex') !== record.node_sha256) throw new GatewayIsolationError('wheel runtime executable changed');
  } finally { await binary.close(); }
  return { schema_version: 1, kind: 'nanobot-private-typescript-pilot', version: record.version, node_version: process.version, python_executable: launch.python, python_sha256: launch.python_sha256, assets: launch.assets, files: record.files };
}
/** Admission requires an explicit profile and a verified installed payload. */
export class GatewayPilotAdmission {
  readonly profile: string; readonly installationRoot: string; readonly packaged: boolean; readonly shared: boolean; readonly source: GatewayRoots; readonly target: GatewayRoots; readonly services: PilotServices; readonly model: string; readonly version: string; readonly installation: GatewayInstallation; readonly assets: GatewayLocalClientAssets; readonly pythonExecutable: string; readonly resourcesScript: string;
  private constructor(value: { profile: string; installationRoot: string; packaged: boolean; shared: boolean; source: GatewayRoots; target: GatewayRoots; services: PilotServices; model: string; version: string; installation: GatewayInstallation; assets: GatewayLocalClientAssets; pythonExecutable: string; resourcesScript: string }) { this.profile = value.profile; this.installationRoot = value.installationRoot; this.packaged = value.packaged; this.shared = value.shared; this.source = value.source; this.target = value.target; this.services = value.services; this.model = value.model; this.version = value.version; this.installation = value.installation; this.assets = value.assets; this.pythonExecutable = value.pythonExecutable; this.resourcesScript = value.resourcesScript; }
  static async open(profile: string, observer: unknown, wheel?: unknown): Promise<GatewayPilotAdmission> {
    if ((wheel === undefined && process.platform !== 'linux') || process.version !== 'v24.22.3' || !isAbsolute(profile) || await canonicalStoragePath(profile) !== profile) throw new GatewayIsolationError('explicit Node 24.22.3 private pilot selection required');
    const installationRoot = dirname(fileURLToPath(new URL('../../../../manifest.json', import.meta.url)));
    const manifest = wheel === undefined ? await privateJson(join(installationRoot, 'installation.json'), 16 * 1024 * 1024) : await wheelInstallation(installationRoot, wheel);
    if (manifest.schema_version !== 1 || manifest.kind !== 'nanobot-private-typescript-pilot' || typeof manifest.version !== 'string' || manifest.node_version !== process.version || typeof manifest.python_executable !== 'string' || !object(manifest.files) || !object(manifest.assets)) throw new GatewayIsolationError('actual installed pilot payload is required');
    const base = await canonicalStoragePath(installationRoot); if (base !== installationRoot) throw new GatewayIsolationError('installed pilot root has an alias');
    const files = manifest.files;
    let count = 0; const inventory = new Set<string>();
    async function verify(directory: string, prefix = ''): Promise<void> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const relative = prefix + entry.name, path = join(directory, entry.name); if (relative === 'installation.json') continue;
        if (++count > 100000) throw new GatewayIsolationError('installed pilot payload capacity exceeded');
        if (entry.isDirectory()) await verify(path, relative + '/');
        else if (entry.isFile()) { const expected = files[relative]; if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/u.test(expected)) throw new GatewayIsolationError('installed pilot payload inventory changed'); const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); try { const info = await file.stat(); if (!info.isFile() || info.nlink !== 1) throw new GatewayIsolationError('installed pilot payload has an alias'); const hash = createHash('sha256'); for await (const bytes of file.createReadStream({ autoClose: false })) hash.update(bytes); if (hash.digest('hex') !== expected) throw new GatewayIsolationError('installed pilot payload bytes changed'); } finally { await file.close(); } inventory.add(relative); }
        else throw new GatewayIsolationError('installed pilot payload has an alias');
      }
    }
    if (wheel === undefined) {
      await verify(installationRoot); if (Object.keys(files).length !== inventory.size) throw new GatewayIsolationError('installed pilot payload is incomplete');
    }
    const raw = await privateJson(profile), profileRoot = dirname(profile), source = roots(raw.source), target = roots(raw.target);
    const shared = raw.provenance === 'shared-cutover';
    // The profile's version records its creation release. Packaged upgrades and
    // recovery retain the same schema and profile bytes across runtime releases.
    const profileVersionMatches = typeof raw.version === 'string' && raw.version.length > 0 && raw.version.length <= 128
      && (wheel !== undefined || raw.version === manifest.version);
    if (raw.schema_version !== 1 || raw.runtime !== 'typescript' || !profileVersionMatches || !['synthetic-fixture', 'explicit-source', 'shared-cutover'].includes(String(raw.provenance)) || !object(raw.source_snapshot) || !Object.keys(raw.source_snapshot).length || !Array.isArray(raw.external_owners_disabled) || !['delivery', 'write_recovery'].every(name => (raw.external_owners_disabled as unknown[]).includes(name))) throw new GatewayIsolationError('complete explicit TypeScript profile required');
    if (shared) {
      if (typeof raw.home !== 'string' || !isAbsolute(raw.home) || typeof raw.account !== 'string' ||
          !isAbsolute(raw.account) || dirname(profileRoot) !== join(raw.account, '.nanobot', 'updates', 'runtime-cutover', 'profiles') ||
          ![raw.home, profile].every(path => /^[\x20-\x7e]+$/u.test(path)) ||
          target.configRoot !== join(raw.home, 'config') || target.stateRoot !== join(target.configRoot, 'sessions') ||
          target.workspaceRoot !== join(raw.home, 'workspace')) {
        throw new GatewayIsolationError('shared TypeScript roots do not match the reviewed profile');
      }
      const digest = createHash('sha256').update([profile, raw.home].map(path => path.toLowerCase()).sort().join('\0')).digest('hex');
      const expected = join(raw.account, '.nanobot', 'updates', 'data-locks', 'runtime-owner-' + digest + '.lock');
      const claim = object(wheel) ? wheel.sharedOwner : undefined;
      if (process.platform !== 'linux' || !object(claim) || typeof claim.fd !== 'number' ||
          !Number.isSafeInteger(claim.fd) || claim.fd < 3 || claim.path !== expected ||
          await openedStoragePath(claim.fd) !== claim.path || !sessionFiles.lock(claim.fd, false, false)) {
        throw new GatewayIsolationError('shared TypeScript launch requires its inherited profile claim');
      }
    } else {
      for (const [name, leaf] of [['configRoot', 'config'], ['stateRoot', 'state'], ['workspaceRoot', 'workspace']] as const) if (target[name] !== join(profileRoot, leaf)) throw new GatewayIsolationError('private pilot roots do not match the selected profile');
      const marker = await privateJson(join(target.configRoot, '.typescript-pilot.json')); if (marker.manifest !== profile || marker.runtime !== 'typescript') throw new GatewayIsolationError('private pilot profile owner mismatch');
    }
    for (const path of [...(wheel === undefined ? [installationRoot] : []), profileRoot, ...Object.values(target)]) { const info = await lstat(path); if (!info.isDirectory() || process.getuid && (info.uid !== process.getuid() || info.mode & 0o077)) throw new GatewayIsolationError('pilot roots must be private owned directories'); }
    const isolation = await validateGatewayIsolation(source, target, { packaged: wheel !== undefined }); if (Object.values(target).some(path => path !== Object.values(isolation.target).find(value => value === path))) throw new GatewayIsolationError('private pilot root alias');
    if (!object(raw.services) || !Array.isArray(raw.services.providers) || !raw.services.providers.length || raw.services.providers.length > 32 || !Array.isArray(raw.services.httpOrigins)) throw new GatewayIsolationError('explicit bounded pilot services required');
    if (shared && (raw.services.providers.length !== 1 || raw.services.httpOrigins.length ||
        Object.keys(raw.services).some(key => !['providers', 'httpOrigins'].includes(key)))) {
      throw new GatewayIsolationError('shared TypeScript launch only permits the reviewed text provider');
    }
    const mcp = mcpGrants(raw.services.mcp, raw.provenance === 'synthetic-fixture');
    const mcpOAuth = mcpOAuthGrants(raw.services.mcpOAuth, mcp, raw.provenance === 'synthetic-fixture');
    const agentPlugins = agentPluginGrants(raw.services.agentPlugins);
    const cliApps = cliGrants(raw.services.cliApps);
    if (Boolean(Object.keys(cliApps).length) === raw.external_owners_disabled.includes('cli')) throw new GatewayIsolationError('Conflicting CLI app authority');
    if (Boolean(agentPlugins.length) === raw.external_owners_disabled.includes('plugins')) throw new GatewayIsolationError('Conflicting Agent Plugin authority');
    if ((Object.keys(mcp).length > 0) === raw.external_owners_disabled.includes('mcp')) throw new GatewayIsolationError('Conflicting MCP authority');
    const channels = channelGrants(raw.services.channels, raw.provenance === 'synthetic-fixture');
    if ((Object.keys(channels).length > 0) === raw.external_owners_disabled.includes('channels')) throw new GatewayIsolationError('Conflicting external channel authority');
    const channelConnect = channelConnectGrants(raw.services.channelConnect, channels, raw.provenance === 'synthetic-fixture');
    const oauthProviders = oauthAccess(raw.services.oauthProviders, raw.provenance === 'synthetic-fixture');
    if (raw.services.dream !== undefined && typeof raw.services.dream !== 'boolean') throw new GatewayIsolationError('Dream authority must be an explicit boolean');
    const dream = raw.services.dream === true;
    if (dream && raw.external_owners_disabled.includes('dream')) throw new GatewayIsolationError('Conflicting Dream authority');
    if (raw.services.cron !== undefined && typeof raw.services.cron !== 'boolean') throw new GatewayIsolationError('Cron authority must be an explicit boolean');
    const cron = raw.services.cron === true;
    if (cron === raw.external_owners_disabled.includes('cron')) throw new GatewayIsolationError('Conflicting Cron authority');
    if (raw.services.channelDelivery !== undefined && typeof raw.services.channelDelivery !== 'boolean' ||
        raw.services.channelDelivery === true && (!cron || !Object.keys(channels).length)) throw new GatewayIsolationError('Scheduled external delivery requires explicit Cron and channel grants');
    const channelDelivery = raw.services.channelDelivery === true;
    if (raw.services.triggers !== undefined && typeof raw.services.triggers !== 'boolean') throw new GatewayIsolationError('Local trigger authority must be an explicit boolean');
    const triggers = raw.services.triggers === true;
    if (triggers === raw.external_owners_disabled.includes('triggers')) throw new GatewayIsolationError('Conflicting local trigger authority');
    if (raw.services.subagents !== undefined && typeof raw.services.subagents !== 'boolean') throw new GatewayIsolationError('Subagent authority must be an explicit boolean');
    const subagents = raw.services.subagents === true;
    if (subagents && raw.external_owners_disabled.includes('subagents')) throw new GatewayIsolationError('Conflicting subagent authority');
    const channelProxy = providerProxyAddress(raw.services.channelProxy, raw.provenance === 'synthetic-fixture');
    const mcpProxy = providerProxyAddress(raw.services.mcpProxy, raw.provenance === 'synthetic-fixture');
    if (mcpProxy && !Object.values(mcp).some(value => typeof value === 'string')) throw new GatewayIsolationError('An MCP proxy requires a remote MCP grant');
    const providerProxy = providerProxyAddress(raw.services.providerProxy, raw.provenance === 'synthetic-fixture');
    const providers = raw.services.providers.map(value => { if (!object(value) || typeof value.apiKey !== 'string') throw new GatewayIsolationError('invalid explicit pilot provider'); return Object.freeze({ providerBase: endpoint(value.providerBase), apiKey: value.apiKey }); }), httpOrigins = raw.services.httpOrigins.map(value => endpoint(value, true));
    if (httpOrigins.length > 64 || new Set(httpOrigins).size !== httpOrigins.length || typeof raw.model !== 'string' || !raw.model.trim()) throw new GatewayIsolationError('invalid pilot model or service scope');
    if (!isAbsolute(manifest.python_executable)) throw new GatewayIsolationError('installed Python interpreter required'); const python = await open(manifest.python_executable, 'r'); try { const hash = createHash('sha256'); for await (const bytes of python.createReadStream({ autoClose: false })) hash.update(bytes); if (hash.digest('hex') !== manifest.python_sha256) throw new GatewayIsolationError('owning Python interpreter changed'); } finally { await python.close(); }
    const assets = await GatewayLocalClientAssets.open(join(base, wheel === undefined ? 'python/nanobot/web/dist' : '../web/dist'), manifest.assets as Record<string, string>, wheel !== undefined), installation = gatewayInstallation(observer, manifest.version);
    return new GatewayPilotAdmission({ profile, installationRoot: base, packaged: wheel !== undefined, shared, source: isolation.source, target: isolation.target, services: Object.freeze({ providers: Object.freeze(providers), httpOrigins: Object.freeze(httpOrigins), oauthProviders, channels, channelConnect, mcp, mcpOAuth, agentPlugins, cliApps, ...(mcpProxy ? { mcpProxy } : {}), ...(channelDelivery ? { channelDelivery } : {}), ...(channelProxy ? { channelProxy } : {}), ...(dream ? { dream } : {}), ...(cron ? { cron } : {}), ...(triggers ? { triggers } : {}), ...(subagents ? { subagents } : {}), ...(providerProxy ? { providerProxy } : {}) }), model: raw.model, version: manifest.version, installation, assets, pythonExecutable: manifest.python_executable, resourcesScript: join(base, wheel === undefined ? 'python/nanobot/cli/typescript_resources.py' : '../cli/typescript_resources.py') });
  }
}
