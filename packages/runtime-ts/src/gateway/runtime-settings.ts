import { resolveSandboxLauncher, SandboxLauncherError } from '../execution/sandbox.ts';
import { isDeepStrictEqual } from 'node:util';
import { isIP } from 'node:net';
import { win32 } from 'node:path';
import { saveConfig, Configuration } from '../config/index.ts';
import type { ConfigOptions, ConfigData } from '../config/index.ts';
import { decode, object, rootShape, shapeOf, DecodeError } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { validateConfig, normalizeProxy } from '../config/normalize.ts';
import paths from './runtime-settings.json' with { type: 'json' };
import { GatewayConfiguration } from './configuration.ts';
import { GatewayReadError } from './reads.ts';
const allowed = new Set(paths);
type Shape = typeof rootShape;
function leaf(data: ConfigObject, path: string): { parent: ConfigObject; key: string; shape: Shape } {
  const parts = (path === 'tools.exec.timeout' ? 'tools.exec.max_runtime' : path).split('.'); let parent = data, schema = rootShape;
  for (let index = 0; index < parts.length; index++) {
    const field = Object.entries(shapeOf(schema).properties ?? {}).find(([name, shape]) => name === parts[index] || shape['x-aliases']?.includes(parts[index]));
    if (!field) throw new GatewayReadError(501, `runtime field is not implemented: ${path}`);
    const key = field[1]['x-output'] ?? field[0]; if (index === parts.length - 1) return { parent, key, shape: field[1] };
    const child = parent[key]; if (!object(child)) throw new GatewayReadError(501, `runtime field is not implemented: ${path}`); parent = child; schema = field[1];
  }
  throw new GatewayReadError(400, 'invalid runtime path');
}
function strict(value: Json, schema: Shape, path: string): Json {
  const shape = shapeOf(schema);
  if (shape.anyOf) { for (const branch of shape.anyOf) { try { return strict(value, branch, path); } catch (error) { if (!(error instanceof GatewayReadError || error instanceof DecodeError)) throw error; } } throw new GatewayReadError(400, `${path}: invalid value type`); }
  if (shape.type === 'integer' && (typeof value !== 'number' || !Number.isSafeInteger(value)) || shape.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value)) || shape.type === 'boolean' && typeof value !== 'boolean' || shape.type === 'string' && typeof value !== 'string' || shape.type === 'null' && value !== null || shape.type === 'array' && !Array.isArray(value)) throw new GatewayReadError(400, `${path}: invalid value type`);
  if (Array.isArray(value) && shape.type === 'array') for (const item of value) strict(item, shape.items ?? {}, path);
  return decode(value, { ...shape, 'x-strict': true });
}
function payload(data: ConfigObject): ConfigObject { return Object.fromEntries(paths.map(path => { const item = leaf(data, path); return [path, structuredClone(item.parent[item.key])]; })); }
export const runtimeConfigPayload = payload;
/** Low-level settings persistence only; a partial SettingsPayload is never returned to clients. */
export class GatewayRuntimeSettings {
  readonly #configuration: GatewayConfiguration;
  constructor(path: string | GatewayConfiguration, options: ConfigOptions = {}) { this.#configuration = typeof path === 'string' ? new GatewayConfiguration(path, options) : path; }
  read(): Promise<ConfigObject> { return this.#configuration.run(config => payload(config.data)); }
  update(values: ConfigObject, options: { localBrowser?: boolean } = {}): Promise<{ changed: boolean; runtimeConfig: ConfigObject }> { return this.updateAndProject(values, options, (config, changed) => ({ changed, runtimeConfig: payload(config.data) })); }
  /** Projection and optional admission policy stay in the same FIFO as validation/save. */
  updateAndProject<T>(values: ConfigObject, options: { localBrowser?: boolean; validateChange?: (before: ConfigObject, after: ConfigObject) => void }, project: (config: Configuration, changed: boolean) => T | Promise<T>): Promise<T> { return this.#configuration.run(async current => {
    const unknown = Object.keys(values).filter(path => !allowed.has(path)).sort(); if (unknown.length) throw new GatewayReadError(400, 'Unknown runtime setting: ' + unknown[0]);
    const raw: unknown = JSON.parse(JSON.stringify(current.data)); if (!object(raw)) throw new Error('configuration serialization failed');
    const before = payload(current.data), candidate = raw;
    for (const [path, value] of Object.entries(values)) {
      if (path === 'tools.webui_allow_remote_package_install' && !options.localBrowser && !isDeepStrictEqual(value, before[path])) throw new GatewayReadError(403, 'Change remote installation access from a browser on the gateway host.');
      const item = leaf(candidate, path), parsed = strict(value, item.shape, path); item.parent[item.key] = path === 'network.proxy' ? normalizeProxy(parsed) : parsed;
    }
    const decoded = decode(candidate); if (!object(decoded)) throw new Error('configuration decoding failed'); validateConfig(decoded);
    const after = payload(decoded), integerMinimum: Record<string, number> = { 'agents.defaults.max_tool_iterations': 1, 'agents.defaults.max_tool_result_chars': 1, 'gateway.port': 1 };
    for (const [path, minimum] of Object.entries(integerMinimum)) if (Object.hasOwn(values, path) && Number(after[path]) < minimum) throw new GatewayReadError(400, `${path}: must be at least ${minimum}`);
    if (Object.hasOwn(values, 'gateway.port') && Number(after['gateway.port']) > 65535) throw new GatewayReadError(400, 'gateway.port: must be at most 65535');
    if (Object.hasOwn(values, 'tools.exec.timeout')) { const execution = object(decoded.tools) && object(decoded.tools.exec) ? decoded.tools.exec : {}; if (Number(after['tools.exec.timeout']) > Number(execution.maxRuntimeLimit)) throw new GatewayReadError(400, 'tools.exec.timeout: exceeds the hard runtime limit'); }
    for (const path of ['gateway.host', 'tools.image_generation.save_dir']) if (Object.hasOwn(values, path) && !String(after[path]).trim()) throw new GatewayReadError(400, `${path}: must not be empty`);
    if (Object.hasOwn(values, 'tools.image_generation.save_dir')) { const directory = String(after['tools.image_generation.save_dir']); if (win32.parse(directory).root || directory.startsWith('/') || directory.replaceAll('\\', '/').split('/').includes('..')) throw new GatewayReadError(400, 'tools.image_generation.save_dir: use a relative path inside the media directory'); }
    if (Object.hasOwn(values, 'tools.exec.sandbox') && !['', 'bwrap', 'seatbelt'].includes(String(after['tools.exec.sandbox']))) throw new GatewayReadError(400, 'tools.exec.sandbox: choose no sandbox, bwrap, or seatbelt');
    for (const path of ['tools.exec.allow_patterns', 'tools.exec.deny_patterns']) if (Object.hasOwn(values, path)) for (const pattern of after[path] as string[]) { try { new RegExp(pattern); } catch { throw new GatewayReadError(400, `${path}: invalid regular expression`); } }
    if ((Object.hasOwn(values, 'tools.exec.sandbox_launcher') || Object.hasOwn(values, 'tools.exec.sandbox_rw_binds')) && after['tools.exec.sandbox_launcher']) {
      const expand = (raw: string) => raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => { const value = this.#configuration.environment[name]; if (value === undefined) throw new GatewayReadError(400, 'sandbox_launcher_path_unavailable'); return value; });
      try { await resolveSandboxLauncher(String(after['tools.exec.sandbox']) as 'bwrap' | 'seatbelt', expand(String(after['tools.exec.sandbox_launcher'])), [current.workspacePath, ...(after['tools.exec.sandbox_rw_binds'] as string[]).map(expand)]); } catch (error) { if (error instanceof SandboxLauncherError) throw new GatewayReadError(400, `sandbox_launcher_${error.reason}`); throw error; }
    }
    if (Object.hasOwn(values, 'tools.ssrf_whitelist')) for (const raw of Array.isArray(after['tools.ssrf_whitelist']) ? after['tools.ssrf_whitelist'] : []) { const [address, bits, ...rest] = String(raw).split('/'), family = isIP(address), prefix = bits === undefined ? family === 4 ? 32 : 128 : Number(bits); if (!family || rest.length || bits !== undefined && !/^\d+$/.test(bits) || !Number.isInteger(prefix) || prefix < 0 || prefix > (family === 4 ? 32 : 128)) throw new GatewayReadError(400, 'tools.ssrf_whitelist: enter valid IP addresses or CIDR ranges'); }
    if (values['tools.web.use_proxy'] === true) { const proxy = after['network.proxy']; if (typeof proxy !== 'string' || !proxy) throw new GatewayReadError(400, 'network proxy is not configured'); const resolved = proxy.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => { const value = this.#configuration.environment[name]; if (value === undefined) throw new GatewayReadError(400, 'proxy environment reference is unavailable'); return value; }); if (resolved.includes('${') || !normalizeProxy(resolved)) throw new GatewayReadError(400, 'proxy environment reference is unavailable'); }
    options.validateChange?.(before, after);
    const changed = !isDeepStrictEqual(before, after);
    // decode plus the exported DTO contract establishes ConfigData at this boundary.
    const next = new Configuration(decoded as ConfigData, current.sourcePath, current.userHome, current.oauthSettings);
    const result = await project(next, changed);
    if (changed) await saveConfig(next);
    return result;
  }).catch(error => { if (error instanceof DecodeError) throw new GatewayReadError(400, error.message); throw error; }); }
  async drain(): Promise<void> { await this.#configuration.drain(); }
}
