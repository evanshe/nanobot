import { isDeepStrictEqual } from 'node:util';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { saveConfig } from '../config/index.ts';
import type { Configuration } from '../config/index.ts';
import type { GatewayConfiguration } from './configuration.ts';
import type { ChannelGrants } from './channel-access.ts';
import type { GatewayChannels } from './channels.ts';
import { GatewayReadError } from './reads.ts';
import features from './feature-catalog.json' with { type: 'json' };

const instanceName = /^[A-Za-z0-9_-]{1,64}$/u;
const mutableLists = ['allowFrom', 'allowChannels', 'groupAllowFrom', 'dm.allowFrom', 'group.allowFrom'];
const mutableFlags = ['sendProgress', 'sendToolHints', 'showReasoning', 'showCompactionNotices', 'replyToMessage', 'streaming'];
const settingsPaths = [...mutableLists, ...mutableFlags];
const connectorNames = new Set(['feishu', 'linear', 'qq', 'weixin', 'whatsapp']);
const credentialPaths: Readonly<Record<string, readonly string[]>> = {
  feishu: ['appId', 'appSecret', 'domain', 'identityKey'],
  qq: ['appId', 'secret'],
  weixin: ['token'],
};

export function allowedChannelInstances(name: string, section: ConfigObject): Map<string, ConfigObject> {
  if (name !== 'feishu' || !Array.isArray(section.instances)) return new Map([['default', section]]);
  return new Map(section.instances.filter(object).map((item, index) => {
    const id = String(item.id || item.instanceId || item.instance_id || (index === 0 ? 'default' : `assistant-${index + 1}`));
    return [id, item];
  }).filter(([id]) => typeof id === 'string' && instanceName.test(id)) as [string, ConfigObject][]);
}

function snake(part: string): string { return part.replace(/[A-Z]/gu, letter => '_' + letter.toLowerCase()); }

function get(raw: ConfigObject, path: string): Json | undefined {
  let value: Json = raw;
  for (const segment of path.split('.')) {
    if (!object(value)) return undefined;
    const selected: Json | undefined = value[segment] ?? value[snake(segment)];
    if (selected === undefined) return undefined;
    value = selected;
  }
  return value;
}

function put(raw: ConfigObject, path: string, value: Json): void {
  const keys = path.split('.');
  let item = raw;
  for (const key of keys.slice(0, -1)) {
    const child = item[key];
    if (!object(child)) item[key] = {};
    item = item[key] as ConfigObject;
  }
  const key = keys.at(-1)!;
  if (snake(key) !== key) delete item[snake(key)];
  item[key] = structuredClone(value);
}

function validLocalValue(path: string, value: Json | undefined): value is Json {
  return path === 'enabled' || mutableFlags.includes(path) ? typeof value === 'boolean'
    : mutableLists.includes(path) ? Array.isArray(value) && value.length <= 512 && value.every(item => typeof item === 'string' && item.length > 0 && item.length <= 512)
    : typeof value === 'string' && value.length <= 8192 && !value.includes('${');
}

/** Project only operator-authorized runtime settings from saved configuration. */
export function projectChannelSettings(grants: ChannelGrants, channels: ConfigObject, connects: readonly string[]): ChannelGrants {
  return Object.fromEntries(Object.entries(grants).map(([name, original]) => {
    const active = structuredClone(original);
    const raw = channels[name];
    if (!object(raw)) return [name, active];
    const saved = allowedChannelInstances(name, raw);
    const permitted = ['enabled', ...settingsPaths, ...(connects.includes(name) ? credentialPaths[name] ?? [] : [])];
    for (const [id, target] of allowedChannelInstances(name, active)) {
      const values = saved.get(id);
      if (!values) continue;
      for (const path of permitted) {
        const value = get(values, path);
        if (validLocalValue(path, value)) put(target, path, value);
      }
    }
    return [name, active];
  }));
}

function formValue(kind: string, raw: Json, choices: readonly string[]): Json | undefined {
  if (raw === null || raw === '') return undefined;
  if (kind === 'list') {
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string') return raw.split(/[,\n]/u).map(entry => entry.trim()).filter(Boolean);
  }
  if (kind === 'bool' && (typeof raw === 'boolean' || typeof raw === 'string' && /^(true|false)$/iu.test(raw))) return raw === true || typeof raw === 'string' && raw.toLowerCase() === 'true';
  if (kind === 'int' && (typeof raw === 'number' && Number.isSafeInteger(raw) || typeof raw === 'string' && /^-?\d+$/u.test(raw) && Number.isSafeInteger(Number(raw)))) return Number(raw);
  if (typeof raw === 'string' && (kind === 'string' || kind === 'secret' || kind === 'enum' && choices.includes(raw))) return raw;
  throw new GatewayReadError(400, 'Invalid channel setting value');
}

export class GatewayChannelSettings {
  readonly #config: GatewayConfiguration;
  readonly #grants: ChannelGrants;
  readonly #connects: readonly string[];
  readonly #runtime: GatewayChannels;

  constructor(config: GatewayConfiguration, grants: ChannelGrants, connects: readonly string[], runtime: GatewayChannels) {
    this.#config = config;
    this.#grants = grants;
    this.#connects = connects;
    this.#runtime = runtime;
  }

  has(name: Json | undefined): name is string { return typeof name === 'string' && Object.hasOwn(this.#grants, name); }
  connectAllowed(name: Json | undefined): boolean | undefined {
    return typeof name === 'string' && connectorNames.has(name) ? this.#connects.includes(name) : undefined;
  }

  #target(payload: ConfigObject, connector = false): { name: string; id: string } {
    const name = connector ? payload.channel : payload.name;
    if (!this.has(name)) throw new GatewayReadError(403, 'Channel is outside this profile’s explicit grants');
    const id = payload.instance_id ?? 'default';
    if (typeof id !== 'string' || !instanceName.test(id) || !allowedChannelInstances(name, this.#grants[name]).has(id)) throw new GatewayReadError(404, 'Channel instance is outside this profile’s explicit grants');
    return { name, id };
  }

  #current(config: Configuration, name: string): ConfigObject {
    return projectChannelSettings({ [name]: this.#grants[name] }, config.data.channels, this.#connects)[name];
  }

  #fields(name: string, values: ConfigObject, input: Json | undefined): string[] {
    if (input === undefined) return [];
    if (!object(input)) throw new GatewayReadError(400, 'Channel settings must be an object');
    const fields = features.find(feature => feature.row.name === name)?.row.setup?.fields ?? [];
    const changed: string[] = [];
    for (const [key, raw] of Object.entries(input)) {
      const field = fields.find(item => item.key === key || item.field === key);
      if (!field) throw new GatewayReadError(400, 'Unknown channel setting');
      const value = formValue(field.kind, raw, field.choices);
      if (value === undefined) {
        if (mutableLists.includes(field.field)) { put(values, field.field, []); changed.push(key); }
        continue;
      }
      if (settingsPaths.includes(field.field)) {
        if (!validLocalValue(field.field, value)) throw new GatewayReadError(400, 'Invalid channel policy value');
        put(values, field.field, value);
        changed.push(key);
      } else if (!isDeepStrictEqual(get(values, field.field), value)) throw new GatewayReadError(403, 'Channel connection settings are fixed by the profile grant');
    }
    return changed;
  }

  async action(operation: 'enable' | 'disable' | 'configure' | 'validate', payload: ConfigObject): Promise<ConfigObject> {
    const { name, id } = this.#target(payload);
    if (payload.install_only === true) throw new GatewayReadError(403, 'Channel dependencies belong to the selected installation');
    return this.#config.run(async config => {
      const current = this.#current(config, name), next = structuredClone(current);
      const values = allowedChannelInstances(name, next).get(id)!;
      const saved = this.#fields(name, values, payload.values);
      if (operation === 'validate') {
        const overrides = Object.fromEntries(saved.map(key => [key, payload.values && object(payload.values) ? payload.values[key] : null]));
        return await this.#runtime.control(name, current, 'validate', { instance_id: id, values: overrides });
      }
      if (operation === 'enable' || operation === 'disable') values.enabled = operation === 'enable';
      else if (payload.enable !== undefined) {
        if (typeof payload.enable !== 'boolean') throw new GatewayReadError(400, 'Invalid channel activation');
        if (payload.enable) values.enabled = true;
      }
      if (!isDeepStrictEqual(current, next)) {
        config.data.channels[name] = next;
        await saveConfig(config);
        await this.#runtime.replace(name, next);
      }
      return operation === 'configure' ? { name, saved: true, saved_keys: saved } : {};
    });
  }

  async connect(operation: string, payload: ConfigObject): Promise<ConfigObject> {
    const { name, id } = this.#target(payload, true);
    if (name === 'feishu' && payload.mode === 'add') throw new GatewayReadError(403, 'A new Feishu instance requires an explicit profile grant');
    if (!this.#connects.includes(name)) throw new GatewayReadError(403, 'Channel sign-in requires its own explicit grant');
    return this.#config.run(async config => {
      const current = this.#current(config, name);
      const result = await this.#runtime.control(name, current, 'connect', { ...payload, instance_id: id, action: operation });
      const adopted = result.private_config;
      delete result.private_config;
      if (result.status !== 'succeeded') return result;
      const selected = typeof result.instance_id === 'string' ? result.instance_id : id;
      const values = allowedChannelInstances(name, current).get(selected);
      if (!values) throw new GatewayReadError(403, 'Connected instance is outside this profile’s explicit grants');
      const replacement = object(adopted) ? allowedChannelInstances(name, adopted).get(selected) : undefined;
      if (replacement) for (const key of credentialPaths[name] ?? []) {
        const value = get(replacement, key);
        if (validLocalValue(key, value)) put(values, key, value);
      }
      values.enabled = true;
      config.data.channels[name] = current;
      await saveConfig(config);
      await this.#runtime.replace(name, current);
      return result;
    });
  }
}
