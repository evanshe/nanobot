import type { ConfigData } from '../config/index.ts';
import { decode, object, DecodeError } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { settingsCatalog, settingsRequestKeyIsSecret } from './settings-provider-metadata.ts';
import { GatewayReadError } from './reads.ts';
export function settingsRequestObject(value: Json, field: string): ConfigObject | null { if (value === null || typeof value === 'string' && !stripPythonWhitespace(value)) return null; let result: unknown = value; if (typeof value === 'string') { try { result = JSON.parse(value); } catch { throw new GatewayReadError(400, `${field} must be a JSON object`); } } if (!object(result)) throw new GatewayReadError(400, `${field} must be a JSON object`); return Object.keys(result).length ? result : null; }
export function restoreSettingsRequest(submitted: Json, current: Json | undefined, secret = false, depth = 0): Json {
  if (depth > 64) throw new GatewayReadError(413, 'request settings nesting is too deep');
  if (secret && submitted === settingsCatalog.redacted_secret) return current ?? null;
  if (Array.isArray(submitted)) return submitted.map((item, index) => restoreSettingsRequest(item, Array.isArray(current) ? current[index] : undefined, false, depth + 1));
  if (object(submitted)) return Object.fromEntries(Object.entries(submitted).map(([key, item]) => [key, restoreSettingsRequest(item, object(current) && Object.hasOwn(current, key) ? current[key] : undefined, settingsRequestKeyIsSecret(key), depth + 1)]));
  return submitted;
}
export function parseSettingsApi(value: Json, kind: 'model' | 'provider' = 'model'): ConfigData['agents']['defaults']['api'] { let api = value; if (typeof api === 'string') { try { api = api ? JSON.parse(api) : null; } catch { throw new GatewayReadError(400, 'api must declare supportedApis and a preferredApi from that list'); } } if (api === null) return null; try { return decode(api, { $ref: '#/$defs/' + (kind === 'provider' ? 'ProviderAPIConfig' : 'ModelAPIConfig') }) as ConfigData['agents']['defaults']['api']; } catch (error) { if (!(error instanceof DecodeError)) throw error; throw new GatewayReadError(400, 'api must declare supportedApis and a preferredApi from that list'); } }
