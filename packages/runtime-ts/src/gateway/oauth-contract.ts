import { object } from '../config/decoder.ts';

export const oauthFiles = { openai_codex: 'codex.json', github_copilot: 'github-copilot.json', xai_grok: 'xai.json' } as const;
export type OAuthName = keyof typeof oauthFiles;
export type OAuthAccess = Readonly<{ provider: OAuthName; mockOrigin?: string }>;
export const isOAuthName = (value: unknown): value is OAuthName => typeof value === 'string' && Object.hasOwn(oauthFiles, value);

export function oauthAccess(raw: unknown, synthetic: boolean): readonly OAuthAccess[] {
  if (raw === undefined) return Object.freeze([]);
  if (!Array.isArray(raw) || raw.length > Object.keys(oauthFiles).length) throw new TypeError('invalid pilot OAuth registry');
  const seen = new Set<OAuthName>();
  return Object.freeze(raw.map(value => {
    if (!object(value) || !isOAuthName(value.provider) || seen.has(value.provider) || Object.keys(value).some(key => !['provider', 'mockOrigin'].includes(key))) throw new TypeError('invalid pilot OAuth provider grant');
    seen.add(value.provider);
    const mock = value.mockOrigin;
    if (mock === undefined) return Object.freeze({ provider: value.provider });
    if (!synthetic || typeof mock !== 'string') throw new TypeError('OAuth fixture origin requires a synthetic pilot');
    let url: URL;
    try { url = new URL(mock); } catch { throw new TypeError('invalid OAuth fixture origin'); }
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new TypeError('OAuth fixtures require an explicit loopback HTTP origin');
    return Object.freeze({ provider: value.provider, mockOrigin: url.origin });
  }));
}

export const oauthServices = {
  openai_codex: {
    clientId: 'app_EMoamEEZ73f0CkXaXp7hrann', scope: 'openid profile email offline_access',
    authorization: 'https://auth.openai.com/oauth/authorize', token: 'https://auth.openai.com/oauth/token',
    apiBase: 'https://chatgpt.com/backend-api/codex', completion: 'callback_url',
  },
  github_copilot: {
    clientId: 'Iv1.b507a08c87ecfe98', scope: 'read:user', device: 'https://github.com/login/device/code',
    token: 'https://github.com/login/oauth/access_token', identity: 'https://api.github.com/user',
    apiToken: 'https://api.github.com/copilot_internal/v2/token',
    apiBase: 'https://api.githubcopilot.com', completion: 'device_code',
  },
  xai_grok: {
    clientId: 'b1a00492-073a-47ea-816f-4c329264a828',
    scope: 'openid profile email offline_access grok-cli:access api:access conversations:read conversations:write workspaces:read workspaces:write',
    discovery: 'https://auth.x.ai/.well-known/openid-configuration', token: 'https://auth.x.ai/oauth2/token',
    apiBase: 'https://cli-chat-proxy.grok.com/v1', completion: 'authorization_code',
  },
} as const;

export const copilotHeaders = {
  'user-agent': 'nanobot/0.1',
  'editor-version': 'vscode/1.99.0',
  'editor-plugin-version': 'copilot-chat/0.26.0',
} as const;
export const xaiHeaders = { 'x-grok-client-version': '1.0.13' } as const;

export function oauthEndpoint(access: OAuthAccess, original: string): string {
  if (!access.mockOrigin) return original;
  const url = new URL(original);
  return access.mockOrigin + '/' + access.provider + url.pathname + url.search;
}
