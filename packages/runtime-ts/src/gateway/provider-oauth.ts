import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { ProviderProxy, providerProxyAddress } from '../provider/proxy.ts';
import { ChatTransportError } from '../provider/errors.ts';
import { GatewayReadError } from './reads.ts';
import { copilotHeaders, oauthEndpoint, oauthFiles, oauthServices, xaiHeaders } from './oauth-contract.ts';
import type { OAuthAccess, OAuthName } from './oauth-contract.ts';
import { readScopedLocalBytes } from './settings-local-json.ts';
import { unavailableSettingsOAuth } from './settings-provider-metadata.ts';
import type { SettingsOAuthStatus, SettingsProviderSpec } from './settings-provider-metadata.ts';

type Token = { access: string; refresh: string | null; expires: number; account_id: string | null; binding: string };
type Flow = {
  id: string; state: string; verifier: string; expires: number; abort: AbortController;
  redirect?: string; tokenEndpoint?: string; identityEndpoint?: string; code?: string;
  device?: string; interval: number; nextPoll: number; listener?: Server;
  proxy?: string; completion?: Promise<boolean>; timeout?: ReturnType<typeof setTimeout>;
};
type CatalogResult = { value: ConfigObject[]; source: 'remote' | 'cache' | 'stale' };
type Credential = Readonly<{ token: Token; generation: number; signal: AbortSignal }>;
type Account = {
  grant: OAuthAccess; generation: number; lifecycle: AbortController; queue: Promise<unknown>;
  flow?: Flow; token?: Token | null; refresh?: Promise<Credential>; exchange?: { token: string; expires: number };
  catalog?: { expires: number; value: ConfigObject[]; proxy?: string }; discovery?: { task: Promise<CatalogResult>; proxy?: string };
};
const text = (value: Json | undefined) => typeof value === 'string' ? value : '';
const opaque = () => randomBytes(32).toString('base64url');
const positive = (value: Json | undefined, fallback: number) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(Math.trunc(number), 315_360_000) : fallback;
};
function safeToken(value: Json | undefined): string {
  return typeof value === 'string' && value.length > 0 && value.length <= 48_000 && !/[\x00-\x20\x7f]/u.test(value) ? value : '';
}
function safeAccount(value: Json | undefined): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 320 && !/[\x00-\x1f\x7f]/u.test(value) ? value : null;
}
function nativeRecord(value: Json | undefined): ConfigObject { return object(value) ? value : {}; }
function stateMatches(got: string | null, expected: string): boolean {
  return got !== null && got.length === expected.length && /^[a-zA-Z0-9_-]+$/u.test(got) && timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

function accountFromJwt(value: Json | undefined): string | null {
  const token = safeToken(value);
  if (!token) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return object(payload) ? safeAccount(nativeRecord(payload['https://api.openai.com/auth']).chatgpt_account_id) : null;
  } catch { return null; }
}

async function abortable<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task;
  if (signal.aborted) { void task.catch(() => {}); signal.throwIfAborted(); }
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    void task.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    if (signal.aborted) cancel();
  });
}

class OAuthServiceError extends GatewayReadError {
  readonly providerCode: string;
  constructor(code: string, status = 502) { super(status, status === 401 ? 'Provider authorization is required.' : 'The provider sign-in service rejected the request.'); this.providerCode = code; }
}

/** One launch-scoped authority for private OAuth flows, token rotation and provider enrollment. */
export class GatewayProviderOAuth {
  readonly #accounts = new Map<OAuthName, Account>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #root: string;
  readonly #authorize: (path: string) => Promise<void>;
  readonly #proxy?: { address: string; transport: ProviderProxy };
  #closed = false;
  constructor(root: string, grants: readonly OAuthAccess[], authorize: (path: string) => Promise<void>, proxy?: string) {
    this.#root = root;
    this.#authorize = authorize;
    if (proxy) this.#proxy = { address: proxy, transport: new ProviderProxy(proxy) };
    for (const grant of grants) this.#accounts.set(grant.provider, { grant, generation: 0, lifecycle: new AbortController(), queue: Promise.resolve() });
  }
  has(provider: string): provider is OAuthName { return this.#accounts.has(provider as OAuthName); }
  get enabled(): boolean { return this.#accounts.size > 0; }
  #account(provider: OAuthName): Account {
    const account = this.#accounts.get(provider);
    if (this.#closed) throw new GatewayReadError(503, 'Provider account owner is closed.');
    if (!account) throw new GatewayReadError(404, 'Provider sign-in is unavailable in this profile.');
    return account;
  }
  #track<T>(task: Promise<T>): Promise<T> {
    this.#pending.add(task);
    void task.finally(() => this.#pending.delete(task)).catch(() => {});
    return task;
  }
  #serialize<T>(account: Account, operation: () => Promise<T>): Promise<T> {
    const task = account.queue.then(operation);
    account.queue = task.catch(() => {});
    return this.#track(task);
  }
  #path(account: Account): string { return join(this.#root, 'auth', oauthFiles[account.grant.provider]); }

  async #load(account: Account): Promise<Token | null> {
    if (account.token !== undefined) return account.token;
    const path = this.#path(account);
    await this.#authorize(path);
    const bytes = await readScopedLocalBytes(this.#root, ['auth', oauthFiles[account.grant.provider]], 65536);
    await this.#authorize(path);
    if (!bytes) return account.token = null;
    const info = await lstat(path);
    if (info.mode & 0o077 || info.uid !== process.getuid?.()) throw new GatewayReadError(403, 'Provider credential storage has unsupported permissions.');
    let raw: unknown;
    try { raw = JSON.parse(bytes.toString('utf8')); } catch { return account.token = null; }
    if (!object(raw) || !safeToken(raw.access) || typeof raw.expires !== 'number' || !Number.isSafeInteger(raw.expires)) return account.token = null;
    return account.token = { access: safeToken(raw.access), refresh: safeToken(raw.refresh) || null, expires: raw.expires, account_id: safeAccount(raw.account_id), binding: safeToken(raw.binding) || createHash('sha256').update(safeToken(raw.access)).digest('hex') };
  }

  async #write(account: Account, token: Token, active: () => void): Promise<void> {
    const directory = join(this.#root, 'auth'), path = this.#path(account), contents = JSON.stringify(token) + '\n';
    if (Buffer.byteLength(contents) > 65536) throw new OAuthServiceError('credential_too_large');
    await this.#authorize(path);
    await mkdir(directory, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.() || await realpath(directory) !== directory) throw new GatewayReadError(403, 'Provider credential storage has unsupported identity.');
    const temporary = join(directory, '.oauth-' + opaque());
    const file = await open(temporary, 'wx', 0o600);
    try {
      try { await file.writeFile(contents, 'utf8'); await file.sync(); } finally { await file.close(); }
      await this.#authorize(path);
      await this.#authorize(temporary);
      active();
      await rename(temporary, path);
      account.token = token;
    } finally { await rm(temporary, { force: true }); }
  }

  async snapshot(): Promise<(spec: SettingsProviderSpec) => SettingsOAuthStatus> {
    const statuses = await Promise.all([...this.#accounts].map(async ([provider, account]) => {
      const token = await this.#serialize(account, () => this.#load(account));
      return [provider, { configured: Boolean(token && (token.expires > Date.now() || provider !== 'github_copilot' && token.refresh)), account: token?.account_id ?? null, expires_at: token?.expires ?? null, login_supported: true }] as const;
    }));
    const result = new Map(statuses);
    return spec => this.has(spec.name) ? result.get(spec.name) ?? unavailableSettingsOAuth() : unavailableSettingsOAuth();
  }

  endpoint(provider: OAuthName): string {
    const account = this.#account(provider);
    return oauthEndpoint(account.grant, oauthServices[provider].apiBase);
  }

  approvedProxy(provider: OAuthName, configured: string | null): string {
    const proxy = configured ? providerProxyAddress(configured) : undefined;
    if (provider === 'github_copilot' || !this.#proxy || proxy !== this.#proxy.address) throw new GatewayReadError(501, 'Provider proxy is outside the approved transport scope.');
    return this.#proxy.address;
  }

  async #request(account: Account, path: string, options: { signal: AbortSignal; form?: Record<string, string>; headers?: Record<string, string>; proxy?: string }): Promise<ConfigObject> {
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(20_000)]);
    const headers = { accept: 'application/json', ...(account.grant.provider === 'github_copilot' ? copilotHeaders : account.grant.provider === 'xai_grok' ? xaiHeaders : {}), ...options.headers };
    try {
      const request = { method: options.form ? 'POST' as const : 'GET' as const, headers: new Headers(headers), body: options.form ? new URLSearchParams(options.form) : undefined, signal };
      if (options.proxy) this.approvedProxy(account.grant.provider, options.proxy);
      const response = options.proxy ? await this.#proxy!.transport.fetch(new URL(path), request) : await fetch(path, { ...request, redirect: 'manual' });
      if (!response.body) throw new OAuthServiceError('missing_response');
      const reader = response.body.getReader(), chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.length;
          if (size > 1024 * 1024) throw new OAuthServiceError('response_too_large');
          chunks.push(chunk.value);
        }
      } finally { await reader.cancel(); reader.releaseLock(); }
      const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!object(raw)) throw new OAuthServiceError('invalid_response');
      if (!response.ok) throw new OAuthServiceError(text(raw.error), response.status === 401 || [400, 403].includes(response.status) && ['invalid_grant', 'invalid_token', 'access_denied', 'expired_token'].includes(text(raw.error)) ? 401 : 502);
      return raw;
    } catch (error) {
      options.signal.throwIfAborted();
      if (error instanceof OAuthServiceError) throw error;
      throw new OAuthServiceError('request_failed');
    }
  }

  #stopFlow(flow?: Flow): void {
    if (!flow) return;
    clearTimeout(flow.timeout);
    flow.abort.abort(new GatewayReadError(409, 'Provider sign-in expired or was cancelled.'));
    flow.listener?.closeAllConnections();
    flow.listener?.close();
  }
  #invalidate(account: Account): void {
    account.generation++;
    account.lifecycle.abort(new GatewayReadError(401, 'Provider authorization changed.'));
    account.lifecycle = new AbortController();
    account.exchange = undefined;
    account.catalog = undefined;
    account.refresh = undefined;
    account.discovery = undefined;
  }
  #verifyFlow(account: Account, flow: Flow): void {
    if (this.#closed || account.flow !== flow || flow.abort.signal.aborted || flow.expires <= Date.now()) throw new GatewayReadError(409, 'Provider sign-in expired or was cancelled.');
  }

  async #listen(flow: Flow, port: number, path: string, xai: boolean): Promise<number> {
    const listener = createServer((request, response) => {
      let url: URL;
      try { url = new URL(request.url || '/', 'http://127.0.0.1'); }
      catch { response.writeHead(400); response.end('Invalid provider authorization response.'); return; }
      const port = (listener.address() as AddressInfo | null)?.port;
      const host = request.headers.host, origin = request.headers.origin;
      const local = port && [`localhost:${port}`, `127.0.0.1:${port}`].includes(host ?? '') && url.origin === 'http://127.0.0.1' && url.pathname === path && !flow.abort.signal.aborted;
      const xaiOrigin = 'https://accounts.x.ai';
      const allowedOrigin = xai && origin === xaiOrigin;
      const headers: Record<string, string> = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };
      if (local && allowedOrigin) {
        headers['access-control-allow-origin'] = xaiOrigin;
        headers.vary = 'Origin';
        headers['access-control-allow-private-network'] = 'true';
      }
      if (request.method === 'OPTIONS') {
        const names = request.headers['access-control-request-headers'];
        if (local && allowedOrigin && request.headers['access-control-request-method'] === 'GET' && (!names || names.trim().toLowerCase() === 'content-type')) {
          response.writeHead(204, { ...headers, 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'Content-Type' });
        } else response.writeHead(403, { 'cache-control': 'no-store' });
        response.end();
        return;
      }
      const state = url.searchParams.get('state'), code = url.searchParams.get('code');
      const accepted = local && request.method === 'GET' && (!xai || !origin || allowedOrigin) && stateMatches(state, flow.state) && code && code.length <= 4096;
      if (accepted) flow.code ??= code;
      response.writeHead(accepted ? 200 : 400, headers);
      response.end(accepted ? 'Authorization received. Return to nanobot to finish sign-in.' : 'Invalid provider authorization response.');
    });
    flow.listener = listener;
    return new Promise<number>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(port, '127.0.0.1', () => {
        if (flow.abort.signal.aborted) { listener.close(); reject(flow.abort.signal.reason); }
        else resolve((listener.address() as AddressInfo).port);
      });
    });
  }

  async start(provider: OAuthName, remoteBrowser: boolean, proxy?: string): Promise<ConfigObject> {
    const account = this.#account(provider), service = oauthServices[provider];
    const flow: Flow = { id: opaque(), state: opaque(), verifier: opaque(), expires: Date.now() + 600_000, abort: new AbortController(), interval: 5_000, nextPoll: 0, proxy };
    await this.#serialize(account, async () => {
      this.#account(provider);
      this.#stopFlow(account.flow);
      account.flow = flow;
    });
    const start = async (): Promise<ConfigObject> => {
      const endpoint = (original: string) => oauthEndpoint(account.grant, original);
      let authorization: string, userCode: string | undefined;
      if (provider === 'github_copilot') {
        const service = oauthServices[provider];
        const data = await this.#request(account, endpoint(service.device), { signal: flow.abort.signal, proxy: flow.proxy, form: { client_id: service.clientId, scope: service.scope } });
        flow.device = safeToken(data.device_code);
        userCode = safeToken(data.user_code);
        flow.interval = positive(data.interval, 5) * 1000;
        flow.expires = Date.now() + Math.min(positive(data.expires_in, 900), 900) * 1000;
        authorization = text(data.verification_uri_complete || data.verification_uri);
        const verify = new URL(authorization), allowed = account.grant.mockOrigin ?? 'https://github.com';
        if (!flow.device || !userCode || verify.origin !== allowed || verify.username || verify.password) throw new OAuthServiceError('invalid_device_prompt');
      } else {
        const callback = provider === 'openai_codex' ? '/auth/callback' : '/callback';
        const fixedPort = provider === 'openai_codex' ? 1455 : 0;
        const port = !remoteBrowser || provider === 'xai_grok' ? await this.#listen(flow, fixedPort, callback, provider === 'xai_grok').catch(error => {
          if (provider === 'openai_codex' && (error as NodeJS.ErrnoException).code === 'EADDRINUSE') return fixedPort;
          throw error;
        }) : fixedPort;
        flow.redirect = `http://${provider === 'openai_codex' ? 'localhost' : '127.0.0.1'}:${port}${callback}`;
        const challenge = createHash('sha256').update(flow.verifier).digest('base64url');
        if (provider === 'openai_codex') {
          authorization = endpoint(oauthServices[provider].authorization);
          flow.tokenEndpoint = endpoint(oauthServices[provider].token);
        } else {
          const discovered = await this.#request(account, endpoint(oauthServices[provider].discovery), { signal: flow.abort.signal, proxy: flow.proxy });
          const issuer = account.grant.mockOrigin ?? 'https://auth.x.ai';
          const scoped = (value: Json | undefined) => {
            const url = new URL(text(value));
            if (url.origin !== issuer || url.username || url.password || url.hash) throw new OAuthServiceError('unexpected_endpoint');
            return url.href;
          };
          if (text(discovered.issuer).replace(/\/$/u, '') !== issuer) throw new OAuthServiceError('unexpected_issuer');
          authorization = scoped(discovered.authorization_endpoint);
          flow.tokenEndpoint = scoped(discovered.token_endpoint);
          if (discovered.userinfo_endpoint) flow.identityEndpoint = scoped(discovered.userinfo_endpoint);
        }
        const url = new URL(authorization);
        const params = { response_type: 'code', client_id: service.clientId, redirect_uri: flow.redirect, scope: service.scope, code_challenge: challenge, code_challenge_method: 'S256', state: flow.state,
          ...(provider === 'openai_codex' ? { originator: 'nanobot', codex_cli_simplified_flow: 'true', id_token_add_organizations: 'true' } : { nonce: opaque(), referrer: 'nanobot' }) };
        for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
        authorization = url.href;
      }
      this.#verifyFlow(account, flow);
      flow.timeout = setTimeout(() => void this.cancel(provider, flow.id).catch(() => {}), Math.max(1, flow.expires - Date.now()));
      flow.timeout.unref();
      return { status: 'authorization_required', provider, flow_id: flow.id, authorization_url: authorization, expires_in: Math.ceil((flow.expires - Date.now()) / 1000), completion_input: service.completion, ...(userCode ? { user_code: userCode } : {}) };
    };
    try { return await this.#track(start()); }
    catch (error) {
      await this.cancel(provider, flow.id).catch(() => {});
      if (error instanceof GatewayReadError) throw error;
      throw new OAuthServiceError('invalid_provider_response');
    }
  }

  #token(payload: ConfigObject, provider: OAuthName, previous?: Token, identity?: string | null): Token {
    const access = safeToken(payload.access_token);
    if (!access) throw new OAuthServiceError('missing_access');
    const defaultTtl = provider === 'github_copilot' ? 315_360_000 : 3600;
    return {
      access, refresh: safeToken(payload.refresh_token) || previous?.refresh || null,
      expires: Date.now() + positive(payload.expires_in, defaultTtl) * 1000,
      binding: previous?.binding ?? opaque(),
      account_id: identity ?? (provider === 'openai_codex' ? accountFromJwt(payload.id_token) ?? accountFromJwt(payload.access_token) : null) ?? previous?.account_id ?? null,
    };
  }

  async cancel(provider: OAuthName, id: string): Promise<void> {
    const account = this.#account(provider);
    await this.#serialize(account, async () => {
      if (account.flow?.id !== id) return;
      this.#stopFlow(account.flow);
      account.flow = undefined;
    });
  }

  async complete(provider: OAuthName, id: string, response?: string): Promise<boolean> {
    const account = this.#account(provider), flow = account.flow;
    if (!flow || flow.id !== id) throw new GatewayReadError(410, 'Provider sign-in expired. Start again.');
    this.#verifyFlow(account, flow);
    if (response && provider !== 'github_copilot') {
      let received = response.trim();
      if (provider === 'openai_codex' || /^https?:/iu.test(received)) {
        let parsed: URL;
        try { parsed = new URL(received); } catch { throw new GatewayReadError(400, 'Paste the full provider callback URL.'); }
        const expected = new URL(flow.redirect!);
        if (parsed.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || parsed.port !== expected.port || parsed.pathname !== expected.pathname || !stateMatches(parsed.searchParams.get('state'), flow.state) || parsed.username || parsed.password) throw new GatewayReadError(400, 'Provider callback state or address does not match this sign-in.');
        received = parsed.searchParams.get('code') || '';
      }
      if (!received || received.length > 4096 || /[\x00-\x20\x7f]/u.test(received)) throw new GatewayReadError(400, 'Provider authorization code is invalid.');
      if (flow.code && flow.code !== received) throw new GatewayReadError(409, 'A provider authorization code is already being processed.');
      flow.code ??= received;
    }
    if (flow.completion) return flow.completion;
    if (provider === 'github_copilot' ? Date.now() < flow.nextPoll : !flow.code) return false;
    const work = async () => {
      this.#verifyFlow(account, flow);
      let payload: ConfigObject, identity: string | null = null;
      if (provider === 'github_copilot') {
        const service = oauthServices[provider];
        flow.nextPoll = Date.now() + flow.interval;
        payload = await this.#request(account, oauthEndpoint(account.grant, service.token), { signal: flow.abort.signal, proxy: flow.proxy, form: { client_id: service.clientId, device_code: flow.device!, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' } });
        if (payload.error === 'authorization_pending' || payload.error === 'slow_down') {
          if (payload.error === 'slow_down') { flow.interval = Math.min(60_000, flow.interval + 5000); flow.nextPoll = Date.now() + flow.interval; }
          return false;
        }
        if (payload.error) throw new OAuthServiceError(text(payload.error));
        if (safeToken(payload.access_token)) {
          const profile = await this.#request(account, oauthEndpoint(account.grant, service.identity), { signal: flow.abort.signal, proxy: flow.proxy, headers: { authorization: `token ${safeToken(payload.access_token)}` } }).catch(() => ({} as ConfigObject));
          identity = safeAccount(profile.login);
        }
      } else {
        const service = oauthServices[provider];
        payload = await this.#request(account, flow.tokenEndpoint!, { signal: flow.abort.signal, proxy: flow.proxy, form: { grant_type: 'authorization_code', code: flow.code!, code_verifier: flow.verifier, redirect_uri: flow.redirect!, client_id: service.clientId } });
        if (flow.identityEndpoint && safeToken(payload.access_token)) {
          const profile = await this.#request(account, flow.identityEndpoint, { signal: flow.abort.signal, proxy: flow.proxy, headers: { authorization: `Bearer ${safeToken(payload.access_token)}` } }).catch(() => ({} as ConfigObject));
          identity = safeAccount(profile.email ?? profile.sub);
        }
      }
      const token = this.#token(payload, provider, undefined, identity);
      await this.#serialize(account, async () => {
        this.#verifyFlow(account, flow);
        await this.#write(account, token, () => this.#verifyFlow(account, flow));
        this.#invalidate(account);
        account.flow = undefined;
        this.#stopFlow(flow);
      });
      return true;
    };
    const task = this.#track(work().catch(async error => { await this.cancel(provider, id).catch(() => {}); throw error; }));
    flow.completion = task;
    try { return await task; } finally { if (flow.completion === task) flow.completion = undefined; }
  }

  async logout(provider: OAuthName): Promise<void> {
    const account = this.#account(provider);
    await this.#serialize(account, async () => {
      const path = this.#path(account);
      await this.#authorize(path);
      this.#stopFlow(account.flow);
      account.flow = undefined;
      this.#invalidate(account);
      await rm(path, { force: true });
      account.token = null;
    });
  }

  async credential(provider: OAuthName, signal?: AbortSignal, staleToken?: string, proxy?: string): Promise<Credential> {
    const account = this.#account(provider);
    const { token, generation, lifecycle } = await abortable(this.#serialize(account, async () => ({ token: await this.#load(account), generation: account.generation, lifecycle: account.lifecycle })), signal);
    if (!token) throw new ChatTransportError('Provider sign-in is required.', { status: 401, kind: 'oauth_auth_required', shouldRetry: false });
    const force = token.access === staleToken;
    const active = () => { if (account.generation !== generation || account.lifecycle !== lifecycle) throw new GatewayReadError(401, 'Provider authorization changed.'); lifecycle.signal.throwIfAborted(); };
    const fetchToken = async (): Promise<Credential> => {
      active();
      if (provider === 'github_copilot') {
        if (token.expires <= Date.now()) throw new ChatTransportError('GitHub provider sign-in expired.', { status: 401, kind: 'oauth_auth_required', shouldRetry: false });
        if (account.exchange && account.exchange.expires > Date.now() + 60_000 && account.exchange.token !== staleToken) return { token: { ...token, access: account.exchange.token }, generation, signal: lifecycle.signal };
        const result = await this.#request(account, oauthEndpoint(account.grant, oauthServices[provider].apiToken), { signal: lifecycle.signal, headers: { authorization: `token ${token.access}` } });
        active();
        const access = safeToken(result.token);
        if (!access) throw new OAuthServiceError('missing_access');
        account.exchange = { token: access, expires: typeof result.expires_at === 'number' ? result.expires_at * 1000 : Date.now() + positive(result.refresh_in, 1500) * 1000 };
        return { token: { ...token, access }, generation, signal: lifecycle.signal };
      }
      const margin = provider === 'xai_grok' ? 300_000 : 60_000;
      if (!force && token.expires > Date.now() + margin || !force && !token.refresh && token.expires > Date.now()) return { token, generation, signal: lifecycle.signal };
      if (!token.refresh) throw new ChatTransportError('Provider sign-in expired.', { status: 401, kind: 'oauth_auth_required', shouldRetry: false });
      const service = oauthServices[provider];
      const result = await this.#request(account, oauthEndpoint(account.grant, service.token), { signal: lifecycle.signal, proxy, form: { grant_type: 'refresh_token', refresh_token: token.refresh, client_id: service.clientId } });
      const replacement = this.#token(result, provider, token);
      await this.#serialize(account, async () => { active(); await this.#write(account, replacement, active); });
      return { token: replacement, generation, signal: lifecycle.signal };
    };
    const task = account.refresh ?? this.#track(fetchToken().catch(error => {
      if (error instanceof OAuthServiceError && error.status === 401) throw new ChatTransportError('Provider sign-in expired.', { status: 401, kind: 'oauth_auth_required', shouldRetry: false });
      throw error;
    }).finally(() => { if (account.refresh === task) account.refresh = undefined; }));
    account.refresh = task;
    return abortable(task, signal);
  }

  copilotModelApi(model: string, automatic: 'responses' | 'chat_completions'): { api: 'responses' | 'chat_completions'; fallbackToChat: boolean } | undefined {
    const id = model.replace(/^github[-_]copilot\//iu, ''), row = this.#accounts.get('github_copilot')?.catalog?.value.find(candidate => candidate.id === id);
    if (!row || row.model_picker_enabled !== true || nativeRecord(row.policy).state === 'disabled' || !Array.isArray(row.supported_endpoints)) return;
    const chat = row.supported_endpoints.includes('/chat/completions'), responses = row.supported_endpoints.includes('/responses');
    if (!chat && !responses) return;
    return { api: responses && (automatic === 'responses' || !chat) ? 'responses' : 'chat_completions', fallbackToChat: chat };
  }

  async catalog(provider: OAuthName, signal?: AbortSignal, refresh = false, proxy?: string): Promise<CatalogResult> {
    const account = this.#account(provider);
    if (!refresh && account.catalog && account.catalog.expires > Date.now() && account.catalog.proxy === proxy) return { value: structuredClone(account.catalog.value), source: 'cache' };
    const discover = async (): Promise<CatalogResult> => {
      const auth = await this.credential(provider, account.lifecycle.signal, undefined, proxy);
      const headers: Record<string, string> = { authorization: `Bearer ${auth.token.access}` };
      if (provider === 'openai_codex') {
        if (!auth.token.account_id) throw new OAuthServiceError('missing_account', 401);
        headers['chatgpt-account-id'] = auth.token.account_id;
        headers.originator = 'nanobot';
      }
      if (provider === 'xai_grok') {
        headers['x-xai-token-auth'] = 'xai-grok-cli';
        headers['x-grok-client-identifier'] = 'nanobot';
        headers['x-grok-client-mode'] = 'headless';
        if (auth.token.account_id) headers[auth.token.account_id.includes('@') ? 'x-email' : 'x-userid'] = auth.token.account_id;
      }
      const url = this.endpoint(provider) + '/models' + (provider === 'openai_codex' ? '?client_version=99.99.99' : '');
      try {
        const data = await this.#request(account, url, { signal: auth.signal, headers, proxy });
        auth.signal.throwIfAborted();
        const raw = data.data ?? data.models;
        if (!Array.isArray(raw) || raw.length > 2000) throw new OAuthServiceError('invalid_catalog');
        const value = raw.filter(object);
        if (!value.length) throw new OAuthServiceError('empty_catalog');
        account.catalog = { expires: Date.now() + 600_000, value, proxy };
        return { value, source: 'remote' };
      } catch (error) {
        auth.signal.throwIfAborted();
        if (account.catalog && account.catalog.proxy === proxy && !(error instanceof OAuthServiceError && error.status === 401)) return { value: account.catalog.value, source: 'stale' };
        throw error;
      }
    };
    const task = account.discovery?.proxy === proxy && account.discovery ? account.discovery.task : this.#track(discover().finally(() => { if (account.discovery?.task === task) account.discovery = undefined; }));
    account.discovery = { task, proxy };
    return structuredClone(await abortable(task, signal));
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const account of this.#accounts.values()) { this.#stopFlow(account.flow); account.flow = undefined; this.#invalidate(account); }
    this.#proxy?.transport.close();
    await Promise.allSettled([...this.#pending]);
  }
}
