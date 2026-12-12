import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { GatewayCredentials, secretMatches } from './auth.ts';
export type GatewayIdentity = { protocolVersion: 1; gatewayId: string; webui: { version: string; min_protocol: 1; max_protocol: 1; capabilities: string[] } };
export type GatewayHttpOptions = { secret: string; version: string; port?: number; tokenTtlSeconds?: number; maximumTokens?: number };
export type GatewayHttp = { url: string; identity: GatewayIdentity; credentials: GatewayCredentials; close(): Promise<void> };
export function singleHeader(request: IncomingMessage, name: string): string | undefined {
  const values: string[] = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) if (request.rawHeaders[index].toLowerCase() === name.toLowerCase()) values.push(request.rawHeaders[index + 1]);
  return values.length === 1 ? values[0] : undefined;
}
export function bearer(request: IncomingMessage): string | undefined {
  const value = singleHeader(request, 'authorization');
  return value?.startsWith('Bearer ') ? value.slice(7) : undefined;
}
export function jsonResponse(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(payload));
}
/** Development listener only: explicit secret, loopback bind, no executable assets or pilot activation. */
export async function startGatewayHttp(options: GatewayHttpOptions): Promise<GatewayHttp> {
  if (!options.secret.trim()) throw new TypeError('gateway requires an explicit bootstrap secret');
  if (!options.version || options.version.length > 80 || /[^\x20-\x7e]/.test(options.version)) throw new TypeError('invalid gateway version');
  const ttl = options.tokenTtlSeconds ?? 600;
  if (!Number.isFinite(ttl) || ttl <= 0) throw new RangeError('invalid credential lifetime');
  const credentials = new GatewayCredentials({ maximum: options.maximumTokens });
  // The incomplete adapter intentionally cannot declare core, even for a matching package version.
  const identity: GatewayIdentity = { protocolVersion: 1, gatewayId: credentials.gatewayId, webui: { version: options.version, min_protocol: 1, max_protocol: 1, capabilities: [] } };
  let url = '';
  const server = createServer((request, response) => {
    const parsed = new URL(request.url ?? '/', 'http://gateway.invalid');
    if (request.method !== 'GET') { jsonResponse(response, 405, { error: 'Method not allowed' }); return; }
    if (parsed.pathname === '/health') { jsonResponse(response, 503, { status: 'degraded', ready: false, process: 'alive' }); return; }
    if (parsed.pathname === '/webui/bootstrap' || parsed.pathname === '/webui/terminal' || parsed.pathname === '/auth/token') {
      if (!secretMatches(bearer(request), options.secret) && !secretMatches(singleHeader(request, 'x-nanobot-auth'), options.secret)) { jsonResponse(response, 401, { error: 'Unauthorized' }); return; }
      if (parsed.pathname === '/webui/terminal') { jsonResponse(response, 200, identity); return; }
      const bootstrap = parsed.pathname === '/webui/bootstrap', issued = credentials.issue(ttl, bootstrap ? 'webui' : 'client', bootstrap);
      if (!issued) { jsonResponse(response, 429, { error: 'too many outstanding tokens' }); return; }
      jsonResponse(response, 200, bootstrap ? { ...issued, terminal: identity, ws_path: '/ws', ws_url: url.replace('http:', 'ws:') + '/ws', model_name: '', runtime_surface: 'typescript-development', runtime_capabilities: [] } : issued);
      return;
    }
    if (parsed.pathname.startsWith('/api/')) {
      const values = parsed.searchParams.getAll('token'), token = bearer(request) || (values.length === 1 ? values[0] : '');
      if (!credentials.checkApi(token || '')) { jsonResponse(response, 401, { error: 'Unauthorized' }); return; }
    }
    jsonResponse(response, 404, { error: 'API route not found' });
  });
  server.on('upgrade', (_request, socket) => { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('gateway listener has no TCP address'); }
  url = `http://127.0.0.1:${address.port}`;
  return { url, identity, credentials, async close() { credentials.clear(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); } };
}
