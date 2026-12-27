import { createHash, randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Agent } from 'node:http';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { ScopedHttpClient } from '../execution/http.ts';
import { OutboundNetworkPolicy } from '../security/network.ts';
import { atomicPrivateWrite } from '../session/files.ts';
import { GatewayReadError } from './reads.ts';
import { readScopedLocalBytes } from './settings-local-json.ts';

export const mcpOAuthCallbackPath = '/auth/mcp/callback';
export type McpOAuthGrant = Readonly<{ issuer: string; clientId?: string; scope?: string }>;
type Flow = {
  name: string; resource: string; redirect: string; issuer: string; tokenEndpoint: string; clientId: string; verifier: string;
  grantFingerprint: string; id: string; state: string; expires: number; url: string; status: 'authorization_required' | 'connecting' | 'connected' | 'authorized' | 'failed' | 'cancelled';
  agent?: (url: URL) => Agent; controller: AbortController; committing?: boolean;
};
type CredentialStore = { version: number; servers: ConfigObject; generations: ConfigObject };
const secret = () => randomBytes(32).toString('base64url');
const fingerprint = (value: string) => createHash('sha256').update(value.trim()).digest('hex');
const tokenString = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 16_384 && /^[\x21-\x7e]+$/u.test(value);
const grantFingerprint = (grant: McpOAuthGrant) => fingerprint(JSON.stringify([new URL(grant.issuer).href, grant.clientId ?? null, grant.scope ?? null]));
const invalidCallback = () => new GatewayReadError(400, 'Invalid or expired MCP OAuth callback');

function oauthEndpoint(value: unknown, issuer: URL): string {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('Invalid MCP OAuth endpoint');
  const url = new URL(value);
  if (url.origin !== issuer.origin || url.username || url.password || url.hash || url.search) throw new Error('MCP OAuth endpoint is outside the approved issuer');
  return url.href;
}

async function exchange(url: string, options: { issuer: string; signal?: AbortSignal; form?: URLSearchParams; registration?: ConfigObject; agent?: (url: URL) => Agent }): Promise<ConfigObject> {
  const issuer = new URL(options.issuer), allowLoopback = issuer.protocol === 'http:';
  const policy = new OutboundNetworkPolicy(allowLoopback ? { allowedOrigins: [issuer.origin] } : {});
  const client = new ScopedHttpClient(policy, options.agent);
  try {
    const body = options.form?.toString() ?? (options.registration ? JSON.stringify(options.registration) : undefined);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = options.form ? 'application/x-www-form-urlencoded' : 'application/json';
    const response = await client.request(oauthEndpoint(url, issuer), {
      method: body === undefined ? 'GET' : 'POST', headers, body, signal: options.signal, allowLoopback,
      followRedirects: false, maxBytes: 512 * 1024, timeoutMs: 8000,
    });
    if (response.status < 200 || response.status >= 300) throw new Error('MCP OAuth endpoint refused the request');
    const value: unknown = JSON.parse(response.body.toString('utf8'));
    if (!object(value) || value.error !== undefined) throw new Error('Invalid MCP OAuth response');
    return value;
  } finally { client.close(); }
}

function tokens(response: ConfigObject, previous?: ConfigObject): ConfigObject {
  if (!tokenString(response.access_token) || String(response.token_type).toLowerCase() !== 'bearer' ||
      response.refresh_token !== undefined && !tokenString(response.refresh_token)) throw new Error('Invalid MCP OAuth token response');
  const expires = response.expires_in;
  if (expires !== undefined && (typeof expires !== 'number' || !Number.isFinite(expires) || expires <= 0)) throw new Error('Invalid MCP OAuth token expiration');
  const refresh = response.refresh_token ?? previous?.refresh_token;
  return { access_token: response.access_token, token_type: 'Bearer',
    ...(refresh ? { refresh_token: refresh } : {}),
    ...(typeof expires === 'number' ? { expires_in: expires, expires_at: Date.now() + expires * 1000 } : {}),
  };
}

export class GatewayMcpOAuth {
  readonly #root: string;
  readonly #path: string;
  readonly #authorize: (path: string) => Promise<void>;
  readonly #flows = new Map<string, Flow>();
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;

  constructor(root: string, authorize: (path: string) => Promise<void>) {
    this.#root = root; this.#path = join(root, 'auth', 'mcp.json'); this.#authorize = authorize;
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.#tail.catch(() => {}).then(operation);
    this.#tail = work;
    return work;
  }

  async #read(): Promise<CredentialStore> {
    await this.#authorize(this.#path);
    const bytes = await readScopedLocalBytes(this.#root, ['auth', 'mcp.json']);
    const raw: unknown = bytes ? JSON.parse(bytes.toString()) : {};
    if (!object(raw)) throw new Error('Invalid MCP credentials');
    return { version: 1, servers: object(raw.servers) ? raw.servers : {}, generations: object(raw.generations) ? raw.generations : {} };
  }

  async #write(store: CredentialStore): Promise<void> {
    await this.#authorize(this.#path);
    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
    await this.#authorize(this.#path);
    await atomicPrivateWrite(this.#path, JSON.stringify(store, null, 2) + '\n');
  }

  revoke(names: readonly string[]): Promise<void> {
    for (const flow of this.#flows.values()) if (names.includes(flow.name)) this.#cancel(flow);
    return this.#serial(async () => {
      const store = await this.#read();
      for (const name of names) { delete store.servers[name]; store.generations[name] = secret(); }
      await this.#write(store);
    });
  }

  #lookup(id: unknown, field: 'id' | 'state' = 'id'): Flow {
    if (typeof id !== 'string' || id.length !== 43) throw new GatewayReadError(404, 'Unknown or expired MCP OAuth flow');
    for (const [key, flow] of this.#flows) {
      if (flow.expires <= Date.now()) { this.#cancel(flow); this.#flows.delete(key); continue; }
      if (flow[field] === id) return flow;
    }
    throw new GatewayReadError(404, 'Unknown or expired MCP OAuth flow');
  }

  #payload(flow: Flow): ConfigObject {
    return { flow_id: flow.id, name: flow.name, status: flow.status, completion_input: 'callback_url',
      expires_in: Math.max(0, Math.floor((flow.expires - Date.now()) / 1000)),
      ...(flow.status === 'authorization_required' ? { authorization_url: flow.url } : {}),
      ...(flow.status === 'failed' ? { error: 'MCP OAuth authorization failed' } : {}),
    };
  }

  status(id: unknown): ConfigObject { return this.#payload(this.#lookup(id)); }

  #cancel(flow: Flow): void {
    flow.controller.abort();
    if (['authorization_required', 'connecting'].includes(flow.status)) flow.status = 'cancelled';
  }

  cancel(id: unknown): ConfigObject {
    const flow = this.#lookup(id);
    if (!flow.committing) this.#cancel(flow);
    return this.#payload(flow);
  }

  async start(name: string, resource: string, redirect: string, grant: McpOAuthGrant, agent?: (url: URL) => Agent): Promise<ConfigObject> {
    if (this.#closed) throw new GatewayReadError(503, 'MCP OAuth is closed');
    for (const [key, flow] of this.#flows) if (flow.name === name || flow.expires <= Date.now()) { this.#cancel(flow); this.#flows.delete(key); }
    if (this.#flows.size >= 64) throw new GatewayReadError(429, 'Too many active MCP OAuth flows');
    const controller = new AbortController(), issuer = new URL(grant.issuer);
    const endpoint = new URL('/.well-known/oauth-authorization-server' + issuer.pathname.replace(/\/$/u, ''), issuer);
    const options = { issuer: issuer.href, signal: controller.signal, agent };
    try {
      const metadata = await exchange(endpoint.href, options);
      if (typeof metadata.issuer !== 'string' || new URL(metadata.issuer).href !== issuer.href ||
          !Array.isArray(metadata.code_challenge_methods_supported) || !metadata.code_challenge_methods_supported.includes('S256')) {
        throw new Error('MCP OAuth issuer or PKCE does not match the profile grant');
      }
      const url = new URL(oauthEndpoint(metadata.authorization_endpoint, issuer));
      const tokenEndpoint = oauthEndpoint(metadata.token_endpoint, issuer);
      let clientId = grant.clientId;
      if (!clientId) {
        const registration = await exchange(oauthEndpoint(metadata.registration_endpoint, issuer), {
          ...options, registration: { client_name: 'nanobot', redirect_uris: [redirect], token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
        });
        if (!tokenString(registration.client_id) || registration.client_secret) throw new Error('MCP OAuth registration did not issue a public client');
        clientId = registration.client_id;
      }
      const state = secret(), verifier = secret(), id = secret();
      url.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource, ...(grant.scope ? { scope: grant.scope } : {}) }).toString();
      const flow: Flow = { name, resource, redirect, grantFingerprint: grantFingerprint(grant), issuer: issuer.href, tokenEndpoint, clientId, verifier, state, id,
        expires: Date.now() + 300_000, url: url.href, status: 'authorization_required', agent, controller };
      if (this.#closed) throw new Error('MCP OAuth is closed');
      this.#flows.set(id, flow);
      return this.#payload(flow);
    } catch { throw new GatewayReadError(502, 'MCP OAuth authorization discovery failed'); }
  }

  async complete(id: unknown, callback: unknown, activate: (name: string, url: string) => () => Promise<boolean>): Promise<ConfigObject> {
    if (typeof callback !== 'string' || Buffer.byteLength(callback) > 16_384) throw invalidCallback();
    let url: URL;
    try { url = new URL(callback); } catch { throw invalidCallback(); }
    const state = url.searchParams.getAll('state'), code = url.searchParams.getAll('code');
    if (state.length !== 1 || code.length !== 1 || !tokenString(code[0]) || url.username || url.password || url.hash) throw invalidCallback();
    const flow = id === undefined ? this.#lookup(state[0], 'state') : this.#lookup(id);
    if (flow.status !== 'authorization_required' || state[0] !== flow.state || url.origin + url.pathname !== flow.redirect) throw invalidCallback();
    const connect = activate(flow.name, flow.resource);
    flow.status = 'connecting';
    try {
      await this.#serial(async () => {
        const signal = flow.controller.signal;
        signal.throwIfAborted();
        const result = await exchange(flow.tokenEndpoint, { issuer: flow.issuer, signal, agent: flow.agent,
          form: new URLSearchParams({ grant_type: 'authorization_code', code: code[0], client_id: flow.clientId,
            redirect_uri: flow.redirect, code_verifier: flow.verifier, resource: flow.resource }),
        });
        const store = await this.#read();
        const next = tokens(result);
        signal.throwIfAborted();
        flow.committing = true;
        store.servers[flow.name] = { server_fingerprint: fingerprint(flow.resource), grant_fingerprint: flow.grantFingerprint, issuer: flow.issuer,
          token_endpoint: flow.tokenEndpoint, client_id: flow.clientId, tokens: next };
        await this.#write(store);
      });
      flow.status = await connect() ? 'connected' : 'authorized';
    } catch { if (!flow.controller.signal.aborted) flow.status = 'failed'; }
    finally { flow.committing = false; }
    return this.#payload(flow);
  }

  authorization(name: string, resource: string, grant: McpOAuthGrant, signal?: AbortSignal, agent?: (url: URL) => Agent): Promise<string> {
    return this.#serial(async () => {
      signal?.throwIfAborted();
      const store = await this.#read();
      const entry = Object.hasOwn(store.servers, name) ? store.servers[name] : undefined;
      if (!object(entry) || entry.server_fingerprint !== fingerprint(resource) || entry.grant_fingerprint !== grantFingerprint(grant) || entry.issuer !== new URL(grant.issuer).href ||
          !tokenString(entry.client_id) || !object(entry.tokens) || !tokenString(entry.tokens.access_token)) {
        throw new Error('MCP OAuth authorization is required');
      }
      if (typeof entry.tokens.expires_at !== 'number' || entry.tokens.expires_at > Date.now() + 1000) return 'Bearer ' + entry.tokens.access_token;
      if (!tokenString(entry.tokens.refresh_token)) throw new Error('MCP OAuth authorization expired');
      const result = await exchange(oauthEndpoint(entry.token_endpoint, new URL(grant.issuer)), { issuer: grant.issuer, signal, agent,
        form: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: entry.tokens.refresh_token, client_id: entry.client_id, resource }),
      });
      const next = tokens(result, entry.tokens);
      signal?.throwIfAborted();
      store.servers[name] = { ...entry, tokens: next };
      await this.#write(store);
      return 'Bearer ' + next.access_token;
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const flow of this.#flows.values()) this.#cancel(flow);
    this.#flows.clear();
    await this.#tail.catch(() => {});
  }
}
