import { isIP } from 'node:net';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { GatewayIsolationError } from './isolation.ts';
import featureCatalog from './feature-catalog.json' with { type: 'json' };

const supportedChannels = new Set(featureCatalog.filter(feature => feature.row.type === 'channel' && feature.row.name !== 'websocket').map(feature => feature.row.name));
const privatePath = new Set(['attachmentsDir', 'attachments_dir', 'databasePath', 'database_path', 'mediaDir', 'media_dir', 'stateDir', 'state_dir']);
const loopback = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
export type ChannelGrants = Readonly<Record<string, ConfigObject>>;

function localUrl(value: unknown, schemes: readonly string[]): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return schemes.includes(url.protocol) && loopback.has(url.hostname) && !!url.port && !url.username && !url.password && !url.hash;
  } catch { return false; }
}

function localPort(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535;
}

function syntheticChannel(name: string, config: ConfigObject): boolean {
  switch (name) {
    case 'signal': return ['127.0.0.1', 'localhost'].includes(String(config.daemonHost)) && localPort(config.daemonPort) && config.daemon_host === undefined && config.daemon_port === undefined;
    case 'napcat': return localUrl(config.wsUrl, ['ws:', 'wss:']) && config.ws_url === undefined;
    case 'mattermost': return localUrl(config.serverUrl, ['http:', 'https:']) && config.server_url === undefined;
    case 'matrix': return localUrl(config.homeserver, ['http:', 'https:']);
    case 'mochat': return localUrl(config.baseUrl, ['http:', 'https:']) && config.base_url === undefined;
    case 'email': return [config.imapHost, config.smtpHost].every(host => loopback.has(String(host))) && localPort(config.imapPort) && localPort(config.smtpPort) && ['imap_host', 'smtp_host', 'imap_port', 'smtp_port'].every(key => !(key in config));
    case 'weixin': return localUrl(config.baseUrl, ['http:', 'https:']) && localUrl(config.cdnBaseUrl, ['http:', 'https:']) && config.base_url === undefined && config.cdn_base_url === undefined && typeof config.token === 'string' && !!config.token;
    default: return false;
  }
}

function localListener(name: string, config: ConfigObject): boolean {
  if (name === 'telegram') {
    const host = config.webhookListenHost ?? config.webhook_listen_host;
    return host === undefined || typeof host === 'string' && isIP(host) !== 0 && loopback.has(host);
  }
  if (name === 'linear' || name === 'msteams') return typeof config.host === 'string' && isIP(config.host) !== 0 && loopback.has(config.host);
  return true;
}

export function channelGrants(value: unknown, synthetic: boolean, adapterFixture = false): ChannelGrants {
  if (value === undefined) return Object.freeze({});
  if (!object(value) || Object.keys(value).length > supportedChannels.size) throw new GatewayIsolationError('Invalid explicit channel registry');
  for (const [name, config] of Object.entries(value)) {
    if (!supportedChannels.has(name) || !object(config) || typeof config.enabled !== 'boolean' || JSON.stringify(config).includes('${') || Object.keys(config).some(key => privatePath.has(key))) throw new GatewayIsolationError('Invalid explicit channel grant');
    if (!localListener(name, config) || name === 'msteams' && (config.validateInboundAuth === false || config.validate_inbound_auth === false)) throw new GatewayIsolationError('Channel listeners require local scope and authenticated ingress');
    if (synthetic && !adapterFixture && !syntheticChannel(name, config)) throw new GatewayIsolationError('Synthetic channels require explicit local fixtures');
  }
  return Object.freeze(structuredClone(value) as Record<string, ConfigObject>);
}

export function channelConnectGrants(value: unknown, channels: ChannelGrants, synthetic: boolean): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  const supported = new Set(['feishu', 'linear', 'qq', 'weixin', 'whatsapp']);
  if (!Array.isArray(value) || value.length > supported.size || new Set(value).size !== value.length ||
      value.some(name => typeof name !== 'string' || !supported.has(name) || !Object.hasOwn(channels, name) || synthetic && name !== 'weixin')) {
    throw new GatewayIsolationError('Channel sign-in requires an explicit platform grant');
  }
  return Object.freeze([...value] as string[]);
}
