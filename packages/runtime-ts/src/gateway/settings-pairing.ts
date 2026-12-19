import type { Configuration, ConfigObject } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
import { readInstanceJson } from './settings-local-json.ts';
/** Project pending requests only; this owner cannot authorize senders or save pairing state. */
export async function settingsPairing(config: Configuration, now = Date.now() / 1000): Promise<ConfigObject> {
  const raw = await readInstanceJson(config, ['pairing.json']), pending = object(raw?.pending) ? raw.pending : {}, requests: ConfigObject[] = [];
  if (Object.keys(pending).length > 512) throw new GatewayReadError(413, 'pairing read exceeds pending entry limit');
  for (const [storedCode, value] of Object.entries(pending)) {
    if (!object(value) || typeof value.channel !== 'string' || !value.channel || value.sender_id === null || value.sender_id === undefined || typeof value.expires_at !== 'number' || value.expires_at < now) continue;
    const code = Object.hasOwn(value, 'code') ? value.code : storedCode, sender = value.sender_id, created = value.created_at || 0, expires = value.expires_at;
    if (/^(?:0|[1-9][0-9]*)$/.test(storedCode) || typeof code !== 'string' || typeof sender !== 'string' || typeof created !== 'number' || !Number.isFinite(created) || !Number.isFinite(expires) || !Number.isSafeInteger(Math.trunc(created * 1000)) || !Number.isSafeInteger(Math.trunc(expires * 1000))) throw new GatewayReadError(501, 'unsupported saved pairing projection');
    if ([code, sender, value.channel].some(text => text.length > 512)) throw new GatewayReadError(413, 'pairing read exceeds field limit');
    const delivery = value.delivery_status;
    requests.push({ code, channel: value.channel, sender_id: sender, created_at_ms: created ? Math.trunc(created * 1000) : null, expires_at_ms: expires ? Math.trunc(expires * 1000) : null, expires_in_seconds: expires ? Math.max(0, Math.trunc(expires - now)) : null, ...(typeof delivery === 'string' && ['sending', 'sent', 'failed'].includes(delivery) ? { delivery_status: delivery } : {}) });
  }
  return { requests };
}
