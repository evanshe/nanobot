import { join } from 'node:path';
import type { Configuration, ConfigObject } from '../config/index.ts';
import type { Json } from '../config/decoder.ts';
import { object } from '../config/decoder.ts';
import { pythonString, stripPythonWhitespace } from '../python-text.ts';
import { atomicPrivateWrite, withNamespaceLock } from '../session/files.ts';
import { GatewayReadError } from './reads.ts';
import { readInstanceBytes } from './settings-local-json.ts';
type PairingState = { approved: ConfigObject; pending: ConfigObject; order: string[] };
const binary = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
async function state(config: Configuration, authorize?: (path: string) => Promise<void>): Promise<PairingState> {
  await authorize?.(join(config.runtimeDataDir, 'pairing.json'));
  const bytes = await readInstanceBytes(config, ['pairing.json']); let raw: unknown = {};
  if (bytes) try { raw = JSON.parse(bytes.toString()); } catch { throw new GatewayReadError(501, 'unsupported saved pairing projection'); }
  if (!object(raw)) throw new GatewayReadError(501, 'unsupported saved pairing projection');
  const approved: ConfigObject = Object.fromEntries(Object.entries(object(raw.approved) ? raw.approved : {}).map(([channel, users]) => [channel, [...new Set(Array.isArray(users) ? users.map(item => pythonString(item)) : [])].sort(binary)])), pending = object(raw.pending) ? { ...raw.pending } : {};
  if (Object.keys(pending).length > 512) throw new GatewayReadError(413, 'pairing read exceeds pending entry limit');
  // Source-generated codes are ASCII; retain numeric-key order from the actual JSON file.
  const text = bytes?.toString() ?? '', start = /"pending"\s*:\s*\{/.exec(text)?.index ?? 0, position = (key: string) => { const literal = JSON.stringify(key); let offset = start; while ((offset = text.indexOf(literal, offset)) >= 0) { if (/^\s*:/.test(text.slice(offset + literal.length))) return offset; offset += literal.length; } return Number.MAX_SAFE_INTEGER; }, positions = new Map(Object.keys(pending).map(key => [key, position(key)])), order = Object.keys(pending).sort((a, b) => positions.get(a)! - positions.get(b)!);
  await authorize?.(join(config.runtimeDataDir, 'pairing.json')); return { approved, pending, order };
}
function live(value: Json | undefined, now: number): value is ConfigObject { return object(value) && typeof value.channel === 'string' && !!value.channel && value.sender_id != null && typeof value.expires_at === 'number' && Number.isFinite(value.expires_at) && value.expires_at >= now; }
function payload(data: PairingState, now: number): ConfigObject {
  const requests: ConfigObject[] = [];
  for (const storedCode of data.order) {
    const value = data.pending[storedCode]; if (!live(value, now)) continue;
    const code = pythonString(Object.hasOwn(value, 'code') ? value.code : storedCode), sender = pythonString(value.sender_id), created = value.created_at || 0, expires = Number(value.expires_at);
    if (typeof created !== 'number' || !Number.isFinite(created) || !Number.isSafeInteger(Math.trunc(created * 1000)) || !Number.isSafeInteger(Math.trunc(expires * 1000))) throw new GatewayReadError(501, 'unsupported saved pairing projection');
    if ([code, sender, String(value.channel)].some(text => [...text].length > 512)) throw new GatewayReadError(413, 'pairing read exceeds field limit');
    const delivery = value.delivery_status;
    requests.push({ code, channel: value.channel!, sender_id: sender, created_at_ms: created ? Math.trunc(created * 1000) : null, expires_at_ms: expires ? Math.trunc(expires * 1000) : null, expires_in_seconds: expires ? Math.max(0, Math.trunc(expires - now)) : null, ...(typeof delivery === 'string' && ['sending', 'sent', 'failed'].includes(delivery) ? { delivery_status: delivery } : {}) });
  }
  return { requests };
}
/** Read projection never persists expiry cleanup or changes sender authorization. */
export async function settingsPairing(config: Configuration, now = Date.now() / 1000, authorize?: (path: string) => Promise<void>): Promise<ConfigObject> { return payload(await state(config, authorize), now); }
/** Runs under the shared configuration FIFO; accepted private-file writes drain atomically. */
export async function mutateSettingsPairing(config: Configuration, action: 'approve' | 'deny', values: ConfigObject, now = Date.now() / 1000, authorize?: (path: string) => Promise<void>): Promise<ConfigObject> {
  if (Object.keys(values).some(key => key !== 'code')) throw new GatewayReadError(400, 'invalid pairing request');
  const raw = values.code, code = typeof raw === 'string' ? stripPythonWhitespace(raw) : typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : ''; if (!code) throw new GatewayReadError(400, 'Missing pairing code'); if ([...code].length > 512) throw new GatewayReadError(413, 'pairing code is too long');
  const lock = join(config.runtimeDataDir, '.pairing.lock');
  await authorize?.(lock);
  return withNamespaceLock(lock, async () => {
  const data = await state(config, authorize); for (const key of data.order) if (!live(data.pending[key], now)) delete data.pending[key]; const entry = Object.hasOwn(data.pending, code) ? data.pending[code] : undefined; if (!object(entry)) throw new GatewayReadError(404, 'Pairing code not found or expired');
  const channel = String(entry.channel), sender = pythonString(entry.sender_id); delete data.pending[code];
  if (action === 'approve') { const existing = Object.hasOwn(data.approved, channel) ? data.approved[channel] : undefined; data.approved = { ...data.approved, [channel]: [...new Set([...(Array.isArray(existing) ? existing.map(item => String(item)) : []), sender])].sort(binary) }; }
  const result: ConfigObject = { ...payload(data, now), last_action: action === 'approve' ? { ok: true, action, message: `Approved ${sender} for ${channel}`, channel, sender_id: sender, code } : { ok: true, action, message: `Denied pairing code ${code}`, code } };
  await saveState(config, data, authorize); return result;
  });
}

async function saveState(config: Configuration, data: PairingState, authorize?: (path: string) => Promise<void>): Promise<void> {
  const pending = data.order.filter(key => Object.hasOwn(data.pending, key)).map(key => JSON.stringify(key) + ': ' + JSON.stringify(data.pending[key])).join(',\n    '), encoded = '{\n  "approved": ' + JSON.stringify(data.approved, null, 2) + ',\n  "pending": {\n    ' + pending + '\n  }\n}\n'; if (Buffer.byteLength(encoded) > 1024 * 1024) throw new GatewayReadError(413, 'pairing state is too large');
  await authorize?.(join(config.runtimeDataDir, 'pairing.json')); await atomicPrivateWrite(join(config.runtimeDataDir, 'pairing.json'), encoded);
}

/** The slash revoke shares the exact private store and FIFO with settings approval. */
export async function revokePairing(config: Configuration, channel: string, sender: string, authorize?: (path: string) => Promise<void>): Promise<boolean> {
  const lock = join(config.runtimeDataDir, '.pairing.lock');
  await authorize?.(lock);
  return withNamespaceLock(lock, async () => {
  const data = await state(config, authorize), users = Object.hasOwn(data.approved, channel) ? data.approved[channel] : undefined; if (!Array.isArray(users) || !users.includes(sender)) return false;
  const retained = users.filter(value => value !== sender); if (retained.length) data.approved[channel] = retained; else delete data.approved[channel]; await saveState(config, data, authorize); return true;
  });
}
