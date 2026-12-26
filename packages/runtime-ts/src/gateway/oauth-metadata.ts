import { join } from 'node:path';
import type { Configuration } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import { readScopedLocalBytes } from './settings-local-json.ts';
import { unavailableSettingsOAuth } from './settings-provider-metadata.ts';
import type { SettingsOAuthStatus, SettingsProviderSpec } from './settings-provider-metadata.ts';
const files = { openai_codex: 'codex.json', github_copilot: 'github-copilot.json', xai_grok: 'xai.json' } as const;
export type GatewayOAuthMetadataOptions = { available: readonly (keyof typeof files)[] };
/** Launch-owned availability and instance-local credentials. Never imports, refreshes or discovers host tokens. */
export class GatewayOAuthMetadata {
  readonly #available: ReadonlySet<string>; readonly #authorize: (path: string) => Promise<void>;
  constructor(options: GatewayOAuthMetadataOptions, authorize: (path: string) => Promise<void>) {
    if (!Array.isArray(options.available) || options.available.some(name => !Object.hasOwn(files, name)) || new Set(options.available).size !== options.available.length) throw new TypeError('explicit OAuth backend availability is required');
    this.#available = new Set(options.available); this.#authorize = authorize;
  }
  async snapshot(config: Configuration): Promise<(spec: SettingsProviderSpec) => SettingsOAuthStatus> {
    const statuses = new Map<string, SettingsOAuthStatus>();
    for (const [name, file] of Object.entries(files)) {
      if (!this.#available.has(name)) continue;
      const path = join(config.runtimeDataDir, 'auth', file); await this.#authorize(path);
      const bytes = await readScopedLocalBytes(config.runtimeDataDir, ['auth', file], 65536); await this.#authorize(path);
      let token: unknown; try { token = bytes ? JSON.parse(bytes.toString()) : null; } catch { token = null; }
      // Token loaders reject absent access and invalid expiry. Read metadata only; secrets never leave this owner.
      let access = false, refresh = false, expires: number | null = null, account: string | null = null;
      if (object(token) && typeof token.access === 'string' && (name === 'openai_codex' || token.access)) {
        const rawExpiry = name === 'xai_grok' ? token.expires || 0 : token.expires, parsed = typeof rawExpiry === 'string' && /^[+-]?\d+$/.test(rawExpiry.trim()) ? Number(rawExpiry) : typeof rawExpiry === 'boolean' ? Number(rawExpiry) : rawExpiry;
        const validExpiry = typeof parsed === 'number' && Number.isFinite(parsed) && Number.isSafeInteger(Math.trunc(parsed));
        if (name === 'xai_grok' || validExpiry && Object.hasOwn(token, 'refresh')) { access = Boolean(token.access); expires = validExpiry ? Math.trunc(parsed as number) : 0; refresh = typeof token.refresh === 'string' && Boolean(token.refresh); account = typeof token.account_id === 'string' && (name !== 'xai_grok' || token.account_id) ? token.account_id : null; }
      }
      statuses.set(name, { configured: access && (Boolean(expires && expires > Date.now()) || name !== 'github_copilot' && refresh), account, expires_at: expires, login_supported: true });
    }
    return spec => structuredClone(statuses.get(spec.name) ?? unavailableSettingsOAuth());
  }
}
