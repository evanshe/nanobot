import { Configuration } from '../config/index.ts';
import type { ConfigData } from '../config/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { GatewayReadError } from './reads.ts';
/** Network permission configuration and WebUI preference keep their distinct source owners. */
export function updateNetworkSafetySettings(current: Configuration, payload: ConfigObject): { next: Configuration; changed: boolean; defaultAccessMode?: 'default' | 'full' } {
  const aliases = ['webui_allow_local_service_access', 'webuiAllowLocalServiceAccess', 'allow_local_preview_access', 'allowLocalPreviewAccess', 'webui_default_access_mode', 'webuiDefaultAccessMode']; for (const name of Object.keys(payload)) if (!aliases.includes(name)) throw new GatewayReadError(400, `Unknown network safety setting: ${name}`);
  const scalar = (key: string): string | undefined => { const value = payload[key]; return value === null ? '' : typeof value === 'string' ? value : typeof value === 'boolean' || typeof value === 'number' ? String(value) : undefined; }, allow = (scalar(aliases[0]) ?? scalar(aliases[1])) || (scalar(aliases[2]) ?? scalar(aliases[3])), rawMode = scalar(aliases[4]) ?? scalar(aliases[5]);
  if (allow === undefined && rawMode === undefined) throw new GatewayReadError(400, 'webui_allow_local_service_access or webui_default_access_mode is required');
  let local = current.data.tools.webuiAllowLocalServiceAccess, defaultAccessMode: 'default' | 'full' | undefined;
  if (allow !== undefined) { const value = stripPythonWhitespace(allow).toLowerCase(); if (!['true', 'false', 'yes', 'no', '1', '0'].includes(value)) throw new GatewayReadError(400, 'webui_allow_local_service_access must be boolean'); local = ['true', 'yes', '1'].includes(value); }
  if (rawMode !== undefined) { const mode = stripPythonWhitespace(rawMode).toLowerCase(); if (!['restricted', 'default', 'full'].includes(mode)) throw new GatewayReadError(400, 'webui_default_access_mode must be default or full'); defaultAccessMode = mode === 'full' ? 'full' : 'default'; }
  const changed = local !== current.data.tools.webuiAllowLocalServiceAccess; if (!changed) return { next: current, changed, defaultAccessMode };
  const raw = JSON.parse(JSON.stringify(current.data)) as ConfigData; raw.tools.webuiAllowLocalServiceAccess = local; return { next: new Configuration(raw, current.sourcePath, current.userHome, current.oauthSettings), changed, defaultAccessMode };
}
