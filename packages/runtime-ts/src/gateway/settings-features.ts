import type { ChannelState } from './channels.ts';
import sqlite3 from 'sqlite3';
import { lstat } from 'node:fs/promises';
import { join, relative, sep, isAbsolute, resolve } from 'node:path';
import type { Configuration } from '../config/index.ts';
import { expandUser, mergeMissingDefaults } from '../config/index.ts';
import { object, serialize } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { pythonString, stripPythonWhitespace } from '../python-text.ts';
import { readScopedLocalBytes } from './settings-local-json.ts';
import type { GatewayInstallation } from './installation.ts';
import { canonicalStoragePath } from '../session/location.ts';
import { GatewayReadError } from './reads.ts';
import featureCatalog from './feature-catalog.json' with { type: 'json' };
const truthy = (value: Json | undefined): boolean => Array.isArray(value) ? value.length > 0 : object(value) ? Object.keys(value).length > 0 : Boolean(value);
const present = (value: Json | undefined): boolean => value !== undefined && value !== null && value !== '' && (!Array.isArray(value) || value.length > 0) && (!object(value) || Object.keys(value).length > 0);
function field(section: Json | undefined, path: string): Json | undefined { let value = section; for (const part of path.split('.')) { if (!object(value)) return undefined; const current = value, key = [part, part.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase())].find(candidate => Object.hasOwn(current, candidate)); if (key === undefined) return undefined; value = value[key]; } return value; }
function stringify(value: Json): string { return typeof value === 'boolean' ? String(value) : Array.isArray(value) ? value.map(item => pythonString(item)).join(', ') : object(value) ? JSON.stringify(value, null, 2) : pythonString(value); }
type Feature = { row: ConfigObject & { name: string; type: string }; instance_defaults: ConfigObject; default_enabled: boolean; multi_instance: boolean; snapshots: string[]; secrets: string[]; required: string[][][] };
const catalog = featureCatalog as unknown as readonly Feature[];
const configured = (section: Json, spec: Feature): boolean => Boolean(spec.required.length && spec.required.every(alternatives => alternatives.some(group => group.every(name => present(field(section, name))))));
function snapshot(section: Json, spec: Feature, names: readonly string[]): { values: ConfigObject; fields: string[] } { const values: ConfigObject = {}, fields: string[] = []; for (const name of names) { const value = field(section, name); if (!present(value)) continue; const key = `channels.${spec.row.name}.${name}`; fields.push(key); if (!spec.secrets.includes(name)) values[key] = stringify(value!); } return { values, fields }; }
function instances(section: ConfigObject, spec: Feature, enabledOnly: boolean): { id: string; config: ConfigObject }[] {
  const declared = Array.isArray(section.instances), inherited: ConfigObject = declared ? Object.fromEntries(Object.entries(section).filter(([key]) => key !== 'instances')) : {}, raw: Json[] = declared ? section.instances as Json[] : Object.keys(section).length ? [section] : [{ ...spec.instance_defaults, instanceId: 'default', name: 'nanobot' }], result: { id: string; config: ConfigObject }[] = [], ids = new Set<string>(), identities = new Set<string>();
  for (const [index, entry] of raw.entries()) { if (!object(entry)) continue; const id = stripPythonWhitespace(pythonString(entry.id || entry.instanceId || entry.instance_id || (index ? `assistant-${index + 1}` : 'default'))); if (!id || !/^[A-Za-z0-9_-]+$/.test(id) || ids.has(id)) continue; const config = mergeMissingDefaults(entry, mergeMissingDefaults(inherited, spec.instance_defaults)) as ConfigObject; config.id = id; config.instanceId = id; if (!Object.hasOwn(config, 'name')) config.name = id === 'default' ? 'nanobot' : 'nanobot ' + id; ids.add(id); if (enabledOnly && !truthy(config.enabled)) continue; const app = stripPythonWhitespace(pythonString(config.appId || config.app_id || '')), domain = stripPythonWhitespace(pythonString(config.domain || 'feishu')).toLowerCase() === 'lark' ? 'lark' : 'feishu', identity = app ? domain + ':' + app : ''; if (enabledOnly && identity && identities.has(identity)) continue; if (identity) identities.add(identity); result.push({ id, config }); }
  return result;
}
export type FeatureReadAuthority = { storage?: (path: string) => Promise<void> };
async function localState(config: Configuration, name: string, section: ConfigObject, authority: FeatureReadAuthority): Promise<boolean> {
  if (!['linear', 'weixin', 'whatsapp'].includes(name)) return false;
  const root = config.runtimeDataDir, raw = name === 'weixin' ? join(expandUser(pythonString(field(section, 'stateDir') || join(root, 'weixin')), config.userHome), 'account.json') : name === 'whatsapp' ? expandUser(pythonString(field(section, 'databasePath') || join(root, 'whatsapp-auth/neonize.db')), config.userHome) : join(root, 'linear/state.sqlite3'), path = resolve(raw), suffix = relative(root, path);
  if (!suffix || suffix === '..' || suffix.startsWith('..' + sep) || isAbsolute(suffix)) throw new GatewayReadError(403, 'channel metadata state is outside its isolated instance');
  await authority.storage?.(path); if (await canonicalStoragePath(root) !== root || await canonicalStoragePath(path) !== path) throw new GatewayReadError(403, 'channel metadata state has unsupported identity'); let info; try { info = await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) throw new GatewayReadError(403, 'channel metadata state has unsupported identity');
  if (name === 'whatsapp') return info.size > 0;
  if (name === 'weixin') { const bytes = await readScopedLocalBytes(root, suffix.split(sep)); if (!bytes) return false; try { const value: unknown = JSON.parse(bytes.toString()); return object(value) && Boolean(stripPythonWhitespace(pythonString(value.token || ''))); } catch { return false; } }
  if (info.size > 64 * 1024 * 1024) throw new GatewayReadError(413, 'channel metadata database exceeds read budget');
  for (const extra of ['-wal', '-shm', '-journal']) { await authority.storage?.(path + extra); try { const entry = await lstat(path + extra); if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink > 1) throw new GatewayReadError(403, 'channel metadata sidecar has unsupported identity'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
  let database: sqlite3.Database | undefined;
  try { database = await new Promise<sqlite3.Database>((resolve, reject) => { const instance = new sqlite3.Database(path, sqlite3.OPEN_READONLY | sqlite3.OPEN_FULLMUTEX, error => error ? reject(error) : resolve(instance)); }); database.configure('busyTimeout', 100); const db = database; return await new Promise<boolean>((resolve, reject) => db.get('SELECT 1 FROM installations LIMIT 1', (error: Error | null, row: unknown) => error ? reject(error) : resolve(Boolean(row)))); } catch { return false; } finally { if (database) await new Promise<void>((resolve, reject) => database!.close(error => error ? reject(error) : resolve())); }
}
/** Configuration and actual dependency support only; this never constructs a channel or optional engine. */
export async function settingsFeatures(config: Configuration, installation: GatewayInstallation, authority: FeatureReadAuthority = {}): Promise<ConfigObject> {
  const raw = serialize(config.data) as ConfigObject, channels = object(raw.channels) ? raw.channels : {}, features: ConfigObject[] = [];
  for (const spec of catalog) {
    const installed = installation.feature_support[spec.row.name], row: ConfigObject = { ...structuredClone(spec.row), installed };
    if (spec.row.type !== 'channel') { Object.assign(row, { enabled: installed, configured: installed, ready: installed, status: installed ? 'enabled' : 'missing_dependency' }); features.push(row); continue; }
    const hasSection = object(channels[spec.row.name]), section = hasSection ? channels[spec.row.name] as ConfigObject : {}, active = spec.multi_instance ? instances(section, spec, true) : [], enabled = spec.multi_instance ? active.length > 0 : Object.hasOwn(section, 'enabled') ? truthy(section.enabled) : spec.default_enabled;
    const saved = spec.multi_instance ? instances(section, spec, false) : [], ready = enabled && installed, isConfigured = await localState(config, spec.row.name, section, authority) || (hasSection && (spec.multi_instance ? saved.some(instance => configured(instance.config, spec)) : spec.required.length ? configured(section, spec) : enabled)), fields = snapshot(section, spec, spec.snapshots);
    Object.assign(row, { enabled, configured: isConfigured, ready, status: ready ? 'enabled' : !installed ? 'missing_dependency' : 'not_enabled', restart_pending: false }); if (Object.keys(fields.values).length) row.config_values = fields.values; if (fields.fields.length) row.configured_fields = fields.fields;
    if (spec.multi_instance) { const setup = object(spec.row.setup) ? spec.row.setup : {}, writable = Array.isArray(setup.fields) ? setup.fields.filter(object).map(item => String(item.field)) : []; row.instances = saved.map(instance => { const fields = snapshot(instance.config, spec, writable); return { id: instance.id, name: stripPythonWhitespace(pythonString(field(instance.config, 'name') || instance.id)), display_name: stripPythonWhitespace(pythonString(field(instance.config, 'displayName') || field(instance.config, 'name') || instance.id)), avatar_url: stripPythonWhitespace(pythonString(field(instance.config, 'avatarUrl') || '')), enabled: active.some(item => item.id === instance.id), configured: configured(instance.config, spec), config_values: fields.values, configured_fields: fields.fields }; }); }
    features.push(row);
  }
  return { features, enabled_count: features.filter(feature => feature.enabled === true).length };
}

/** Live listener state is supplied by its owner; absent optional engines cannot appear running. */
export function overlayFeatureRuntime(payload: ConfigObject, websocketRunning: boolean, channelState?: (name: string) => ChannelState | undefined): ConfigObject {
  const missing = 'Enabled channel has no runtime. Check gateway logs.', features = (payload.features as ConfigObject[]).map(original => {
    if (original.type !== 'channel') return original;
    const row = { ...original }, enabled = truthy(row.enabled), name = String(row.name);
    let state: ChannelState = !enabled ? 'stopped' : name === 'websocket' && websocketRunning ? 'running' : channelState?.(name) ?? 'failed';
    if (Array.isArray(row.instances)) {
      const live = row.instances.filter(object).map(instance => {
        const runtime = instance.id === 'default' ? name : `${name}.${instance.id}`;
        const instanceState = !instance.enabled ? 'stopped' : channelState?.(runtime) ?? 'failed';
        return { ...instance, runtime_status: instanceState, running: instanceState === 'running', ...(instanceState === 'failed' ? { runtime_error: instance.id === 'default' ? missing : 'Enabled channel instance has no runtime. Check gateway logs.' } : {}) };
      });
      row.instances = live;
      if (live.some(instance => instance.runtime_status === 'running')) state = 'running';
      else if (live.some(instance => instance.runtime_status === 'starting')) state = 'starting';
    }
    Object.assign(row, { runtime_status: state, running: state === 'running', ready: state === 'running', status: state === 'running' ? 'enabled' : state });
    if (enabled && state === 'failed') row.runtime_error = missing;
    return row;
  });
  return { ...payload, features, enabled_count: features.filter(feature => feature.type === 'channel' ? feature.running === true : feature.enabled === true).length };
}
