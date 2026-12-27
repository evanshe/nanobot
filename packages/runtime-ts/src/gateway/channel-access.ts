import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { GatewayIsolationError } from './isolation.ts';

const supportedChannels = new Set(['signal']);
export type ChannelGrants = Readonly<Record<string, ConfigObject>>;

export function channelGrants(value: unknown, synthetic: boolean): ChannelGrants {
  if (value === undefined) return Object.freeze({});
  if (!object(value) || Object.keys(value).length > supportedChannels.size) throw new GatewayIsolationError('Invalid explicit channel registry');
  for (const [name, config] of Object.entries(value)) {
    if (!supportedChannels.has(name) || !object(config) || typeof config.enabled !== 'boolean' || JSON.stringify(config).includes('${')) throw new GatewayIsolationError('Invalid explicit channel grant');
    if (synthetic && name === 'signal' && (!['127.0.0.1', 'localhost'].includes(String(config.daemonHost)) || typeof config.daemonPort !== 'number' || config.daemonPort < 1 || config.daemonPort > 65535 || config.attachmentsDir !== undefined || config.attachments_dir !== undefined)) throw new GatewayIsolationError('Synthetic Signal channels require an explicit loopback daemon');
  }
  return Object.freeze(structuredClone(value) as Record<string, ConfigObject>);
}
