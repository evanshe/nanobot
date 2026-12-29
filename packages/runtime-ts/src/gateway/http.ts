import { RuntimeMaintenanceError } from '../bus/admission.ts';
import type { RuntimeAdmission } from '../bus/admission.ts';
import { subagentCapabilities } from './subagent-reads.ts';
import type { GatewaySubagentReads } from './subagent-reads.ts';
import { mcpOAuthCallbackPath } from './mcp-oauth.ts';
import { AUTOMATION_CHAT_CAPABILITY, AUTOMATION_EXECUTION_CAPABILITY, CLI_EXECUTION_CAPABILITY, MCP_EXECUTION_CAPABILITY, PLUGIN_EXECUTION_CAPABILITY } from '../../../client-events/message-capabilities.mts';
import { GatewayPilotAdmission } from './pilot-admission.ts';
import type { GatewayWebUI } from './webui.ts';
import { localGatewayResources } from './local-browser.ts';
import type { GatewayLocalResources } from './local-resources.ts';
import type { GatewayLocalClientAssets } from './local-client-assets.ts';
import type { GatewaySkillsMarketplace } from './skills-marketplace.ts';
import type { GatewayAutomations } from './automations.ts';
import type { GatewayTranscription } from './transcription.ts';
import type { GatewayLocalAttachments } from './local-attachments.ts';
import type { GatewayHelpCommands } from './help-command.ts';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { GatewayCredentials, secretMatches } from './auth.ts';
import { GatewayReadError } from './reads.ts';
import type { GatewayReads } from './reads.ts';
import { bindGatewaySockets } from './socket.ts';
import type { GatewaySkills } from './skills.ts';
import type { GatewayMedia } from './media.ts';
import type { GatewayAttachments } from './attachments.ts';
import type { GatewayFilePreviews } from './file-preview.ts';
import type { GatewaySettings } from './settings.ts';
import type { GatewayWorkspaces } from './workspaces.ts';
import type { GatewaySidebarState } from './sidebar.ts';
import type { GatewayChat } from './chat.ts';
export type GatewayIdentity = { protocolVersion: 1; gatewayId: string; webui: { version: string; min_protocol: 1; max_protocol: 1; capabilities: string[] } };
export type GatewayHttpOptions = { admission?: RuntimeAdmission; pilot?: GatewayPilotAdmission; webui?: GatewayWebUI; localResources?: GatewayLocalResources; localAssets?: GatewayLocalClientAssets; marketplace?: GatewaySkillsMarketplace; automations?: GatewayAutomations; subagents?: GatewaySubagentReads; transcription?: GatewayTranscription; maximumMessageBytes?: number; secret: string; version: string; port?: number; tokenTtlSeconds?: number; maximumTokens?: number; reads?: GatewayReads; chat?: GatewayChat; sidebar?: GatewaySidebarState; workspaces?: GatewayWorkspaces; attachments?: GatewayAttachments; media?: GatewayMedia; localAttachments?: GatewayLocalAttachments; skills?: GatewaySkills; settings?: GatewaySettings; commands?: GatewayHelpCommands; previews?: GatewayFilePreviews };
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
/** Loopback transport; only verified installed pilot ownership grants public core. */
export async function startGatewayHttp(options: GatewayHttpOptions): Promise<GatewayHttp> {
  if (options.pilot !== undefined && (!(options.pilot instanceof GatewayPilotAdmission) || !options.webui || options.localAssets !== options.pilot.assets)) throw new TypeError('verified installed pilot owners required');
  if (!options.secret.trim()) throw new TypeError('gateway requires an explicit bootstrap secret');
  if (!options.version || options.version.length > 80 || /[^\x20-\x7e]/.test(options.version)) throw new TypeError('invalid gateway version');
  const ttl = options.tokenTtlSeconds ?? 600;
  if (!Number.isFinite(ttl) || ttl <= 0) throw new RangeError('invalid credential lifetime');
  const credentials = new GatewayCredentials({ maximum: options.maximumTokens });
  // Development compositions remain incomplete; package version alone never grants core.
  const identity: GatewayIdentity = { protocolVersion: 1, gatewayId: credentials.gatewayId, webui: { version: options.version, min_protocol: 1, max_protocol: 1, capabilities: options.pilot?.shared ? ['webui.runtime-cutover.v1'] : options.pilot ? ['webui.core.v1', 'webui.attachments.binary.v1', 'webui.provider-protocols.v1', ...(options.subagents ? subagentCapabilities : []), ...(options.automations?.cronSupported ? [AUTOMATION_CHAT_CAPABILITY, AUTOMATION_EXECUTION_CAPABILITY] : []), ...(options.settings?.dreamSupported ? ['webui.dream.v1'] : []), ...(options.settings?.oauthSupported ? ['webui.provider-oauth.v1'] : []), ...(options.settings?.channelsSupported ? ['webui.channels.execution.v1'] : []), ...(options.settings?.cliSupported ? [CLI_EXECUTION_CAPABILITY] : []), ...(options.settings?.mcpSupported ? [MCP_EXECUTION_CAPABILITY] : []), ...(options.settings?.pluginsSupported ? [PLUGIN_EXECUTION_CAPABILITY] : [])] : [] } };
  await options.localResources?.bindGateway(credentials.gatewayId);
  let url = '', closing = false;
  const handleRequest = (request: IncomingMessage, response: ServerResponse): void => {
    const operation = () => dispatch(request, response);
    void (options.admission ? options.admission.withActivity(operation) : operation()).catch(error => {
      if (response.destroyed) return;
      if (error instanceof RuntimeMaintenanceError) { response.setHeader('Connection', 'close'); jsonResponse(response, 503, { error: error.message }); return; }
      jsonResponse(response, error instanceof GatewayReadError ? error.status : 500, { error: error instanceof GatewayReadError ? error.message : 'gateway read failed' });
    });
  };
  const server = createServer(handleRequest);
  server.on('checkContinue', handleRequest);
  server.on('checkExpectation', (_request, response) => { response.setHeader('Connection', 'close'); jsonResponse(response, 417, { error: 'unsupported expectation' }); });
  async function dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (closing) { response.setHeader('Connection', 'close'); jsonResponse(response, 503, { error: 'gateway is closing' }); return; }
    const parsed = new URL(request.url ?? '/', 'http://gateway.invalid');
    if (options.pilot?.shared && (request.method !== 'GET' ||
        !/^\/(?:health|webui\/(?:bootstrap|terminal)|auth\/token|api\/sessions(?:\/[^/]+\/webui-thread)?|api\/media\/[^/]+\/[^/]+)$/u.test(parsed.pathname))) {
      jsonResponse(response, 501, { error: 'This route is unavailable during shared runtime cutover' });
      return;
    }
    if (parsed.pathname === mcpOAuthCallbackPath && options.settings?.mcpOAuthSupported) {
      if (request.method !== 'GET') { jsonResponse(response, 405, { error: 'Method not allowed' }); return; }
      const flow = await options.settings.mcpOAuthComplete(url + parsed.pathname + parsed.search);
      const ok = flow.status === 'connected' || flow.status === 'authorized';
      response.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff' });
      response.end(ok ? 'MCP authorization complete. You can close this tab.' : 'MCP authorization failed. Return to nanobot to try again.');
      return;
    }
    if (await options.localAssets?.serve(request, response, parsed.pathname)) return;
    if (parsed.pathname === '/api/attachments') {
      response.setHeader('Connection', 'close');
      if (request.method !== 'POST') { jsonResponse(response, 405, { error: 'Method not allowed' }); return; }
      if (!options.attachments) throw new GatewayReadError(503, 'attachment owner unavailable');
      const token = bearer(request) ?? ''; options.attachments.authorizeUpload(token);
      if (request.headers['content-encoding'] || request.headers['transfer-encoding']) throw new GatewayReadError(400, 'unsupported framing');
      const expectation = singleHeader(request, 'expect')?.toLowerCase() ?? '';
      if (request.headers.expect && expectation !== '100-continue') throw new GatewayReadError(417, 'unsupported expectation');
      const length = singleHeader(request, 'content-length'); if (!length || !/^\d+$/.test(length)) throw new GatewayReadError(400, 'invalid Content-Length');
      let name: string; try { name = decodeURIComponent(singleHeader(request, 'x-attachment-name') ?? ''); } catch { throw new GatewayReadError(400, 'invalid attachment name'); }
      const reference = await options.attachments.upload(token, request, singleHeader(request, 'content-type') ?? '', Number(length), name, () => { if (expectation === '100-continue') response.writeContinue(); });
      jsonResponse(response, 201, { reference }); return;
    }
    if (request.method !== 'GET') { jsonResponse(response, 405, { error: 'Method not allowed' }); return; }
    const localMedia = /^\/api\/media\/local\/([A-Za-z0-9_-]+)$/.exec(parsed.pathname); if (localMedia) { if (!options.localAttachments) throw new GatewayReadError(503, 'local media owner unavailable'); await options.localAttachments.serve(localMedia[1], response); return; }
    const media = /^\/api\/media\/([^/]+)\/([^/]+)$/.exec(parsed.pathname);
    if (media) {
      if (!options.media) throw new GatewayReadError(503, 'media owner unavailable');
      await options.media.serve(media[1], media[2], response); return;
    }
    if (parsed.pathname === '/health') { jsonResponse(response, options.pilot ? 200 : 503, { status: options.pilot ? 'ok' : 'degraded', ready: !!options.pilot, process: 'alive' }); return; }
    if (parsed.pathname === '/webui/bootstrap' || parsed.pathname === '/webui/terminal' || parsed.pathname === '/auth/token') {
      if (!secretMatches(bearer(request), options.secret) && !secretMatches(singleHeader(request, 'x-nanobot-auth'), options.secret)) { jsonResponse(response, 401, { error: 'Unauthorized' }); return; }
      if (parsed.pathname === '/webui/terminal') { jsonResponse(response, 200, identity); return; }
      const bootstrap = parsed.pathname === '/webui/bootstrap', modelName = bootstrap ? await options.settings?.runtimeModelName() ?? '' : '';
      if (closing) throw new GatewayReadError(503, 'gateway is closing');
      if (response.destroyed) return;
      const issued = credentials.issue(ttl, bootstrap ? 'webui' : 'client', bootstrap);
      if (!issued) { jsonResponse(response, 429, { error: 'too many outstanding tokens' }); return; }
      jsonResponse(response, 200, bootstrap ? { ...issued, terminal: identity, ws_path: '/ws', ws_url: url.replace('http:', 'ws:') + '/ws', model_name: modelName, runtime_surface: options.pilot ? 'browser' : 'typescript-development', runtime_capabilities: { can_restart_engine: false, can_open_logs: false, can_export_diagnostics: false } } : issued);
      return;
    }
    if (parsed.pathname.startsWith('/api/')) {
      const values = parsed.searchParams.getAll('token'), token = bearer(request) || (values.length === 1 ? values[0] : '');
      if (!credentials.checkApi(token || '')) { jsonResponse(response, 401, { error: 'Unauthorized' }); return; }
      const controller = new AbortController();
      const abort = () => { if (!response.writableEnded) controller.abort(); };
      response.once('close', abort);
      try {
        if (parsed.pathname === '/api/remote-instances') { if (!localGatewayResources(request)) throw new GatewayReadError(403, 'remote_connections_local_only'); if (!options.localResources) throw new GatewayReadError(503, 'local_resource_unavailable'); if ([...parsed.searchParams.keys()].some(key => key !== 'check') || parsed.searchParams.getAll('check').some(value => !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value))) throw new GatewayReadError(400, 'invalid_health_check'); const checks = parsed.searchParams.getAll('check'); jsonResponse(response, 200, await options.localResources.call(checks.length ? 'health' : 'snapshot', { check: checks })); return; }
        if (parsed.pathname === '/api/settings/mcp-oauth/status') {
          if (!options.settings?.mcpOAuthSupported) throw new GatewayReadError(501, 'unsupported capability: ' + MCP_EXECUTION_CAPABILITY);
          const ids = parsed.searchParams.getAll('flow_id');
          if (ids.length !== 1 || !ids[0]) throw new GatewayReadError(400, 'missing MCP OAuth flow ID');
          jsonResponse(response, 200, options.settings.mcpOAuthStatus(ids[0]));
          return;
        }
        if (parsed.pathname === '/api/webui/automations' || parsed.pathname === '/api/webui/automations/chats' || parsed.pathname === '/api/webui/automations/result') { if (!options.automations) throw new GatewayReadError(503, 'automation service unavailable'); jsonResponse(response, 200, await (parsed.pathname.endsWith('/chats') ? options.automations.chats(parsed.searchParams) : parsed.pathname.endsWith('/result') ? options.automations.result(parsed.searchParams) : options.automations.payload())); return; }
        const childTask = /^\/api\/sessions\/([^/]+)\/subagents(?:\/([^/]+)\/webui-thread)?$/.exec(parsed.pathname);
        if (childTask) {
          if (!options.subagents) throw new GatewayReadError(503, 'subagent manager unavailable');
          let key: string, id: string | undefined;
          try { key = decodeURIComponent(childTask[1]); id = childTask[2] ? decodeURIComponent(childTask[2]) : undefined; }
          catch { throw new GatewayReadError(400, 'invalid task key'); }
          const result = id === undefined ? await options.subagents.list(key, parsed.searchParams)
            : await options.subagents.thread(key, id, controller.signal);
          jsonResponse(response, 200, result);
          return;
        }
        const automationSession = /^\/api\/sessions\/([^/]+)\/automations$/.exec(parsed.pathname); if (automationSession) { if (!options.automations) throw new GatewayReadError(503, 'automation service unavailable'); let key: string; try { key = decodeURIComponent(automationSession[1]); } catch { throw new GatewayReadError(400, 'invalid session key'); } jsonResponse(response, 200, await options.automations.payload(key)); return; }
        if (parsed.pathname === '/api/commands') { if (!options.commands) throw new GatewayReadError(503, 'command owner unavailable'); jsonResponse(response, 200, options.commands.palette()); return; }
        if (parsed.pathname === '/api/settings/provider-models') {
          if (!options.settings) throw new GatewayReadError(503, 'settings owner unavailable');
          jsonResponse(response, 200, await options.settings.providerModels(parsed.searchParams, controller.signal)); return;
        }
        if (parsed.pathname === '/api/settings/background-style' || parsed.pathname === '/api/settings/background') {
          if (!options.settings) throw new GatewayReadError(503, 'settings owner unavailable');
          if (parsed.pathname.endsWith('background-style')) jsonResponse(response, 200, await options.settings.backgroundStyle());
          else { const body = await options.settings.background(controller.signal); if (!response.destroyed && !controller.signal.aborted) { response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': body.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' }); response.end(body); } }
          return;
        }
        if (parsed.pathname === '/api/settings/usage') {
          if (!options.settings) throw new GatewayReadError(503, 'settings owner unavailable');
          const payload = await options.settings.usage(parsed.searchParams, controller.signal), etag = 'W/\"' + String(payload.revision) + '\"', condition = singleHeader(request, 'if-none-match') ?? '', matched = condition.split(',').some(value => ['*', etag.slice(2)].includes(value.trim().replace(/^W\//, '')));
          if (!response.destroyed && !controller.signal.aborted) { response.writeHead(matched ? 304 : 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-cache', ETag: etag, 'X-Content-Type-Options': 'nosniff', Vary: 'Accept-Encoding' }); response.end(matched ? undefined : JSON.stringify(payload)); } return;
        }
        if (parsed.pathname === '/api/settings/pairing') {
          if (!options.settings) throw new GatewayReadError(503, 'settings owner unavailable');
          jsonResponse(response, 200, await options.settings.pairing()); return;
        }
        if (parsed.pathname === '/api/settings/version-check') {
          if (!options.settings) throw new GatewayReadError(503, 'settings owner unavailable');
          jsonResponse(response, 200, await options.settings.versionCheck(parsed.searchParams, controller.signal)); return;
        }
        if (parsed.pathname === '/api/settings/nanobot-features') {
          if (!options.settings) throw new GatewayReadError(503, 'settings owner unavailable');
          jsonResponse(response, 200, await options.settings.features()); return;
        }
        if (parsed.pathname === '/api/settings/cli-apps') {
          if (!options.settings) throw new GatewayReadError(503, 'settings owner unavailable');
          jsonResponse(response, 200, await options.settings.cliApps(parsed.searchParams)); return;
        }
        if (parsed.pathname === '/api/settings/mcp-presets') {
          if (!options.settings) throw new GatewayReadError(503, 'settings owner unavailable');
          jsonResponse(response, 200, await options.settings.mcpPresets()); return;
        }
        if (parsed.pathname === '/api/settings/model-api') {
          if (!options.settings) throw new GatewayReadError(503, 'settings owner unavailable');
          jsonResponse(response, 200, await options.settings.modelApi(parsed.searchParams)); return;
        }
        if (parsed.pathname === '/api/settings') {
          if (!options.settings) throw new GatewayReadError(503, 'settings owner unavailable');
          jsonResponse(response, 200, await options.settings.read()); return;
        }
        if (['/api/webui/skills/search', '/api/webui/skills/trending', '/api/webui/skills/trends'].includes(parsed.pathname) && options.marketplace) { jsonResponse(response, 200, await (parsed.pathname.endsWith('/trends') ? options.marketplace.trends(parsed.searchParams, controller.signal) : options.marketplace.read(parsed.pathname.endsWith('/search') ? 'search' : 'trending', parsed.searchParams, controller.signal))); return; }
        if (parsed.pathname === '/api/webui/skills' || parsed.pathname.startsWith('/api/webui/skills/')) {
          if (!options.skills) throw new GatewayReadError(503, 'skill owner unavailable');
          const raw = parsed.pathname.slice('/api/webui/skills/'.length);
          if (['search', 'trending', 'trends', 'install', 'update', 'delete'].includes(raw)) throw new GatewayReadError(501, 'skill package interfaces are not implemented');
          let name: string; try { name = decodeURIComponent(raw); } catch { throw new GatewayReadError(400, 'invalid skill name'); }
          jsonResponse(response, 200, parsed.pathname === '/api/webui/skills' ? await options.skills.read() : await options.skills.detail(name)); return;
        }
        if (parsed.pathname === '/api/workspaces' || parsed.pathname === '/api/workspaces/directories') {
          if (!options.workspaces) throw new GatewayReadError(503, 'workspace owner unavailable');
          jsonResponse(response, 200, parsed.pathname === '/api/workspaces' ? await options.workspaces.payload() : await options.workspaces.browse(parsed.searchParams, controller.signal)); return;
        }
        if (parsed.pathname === '/api/webui/sidebar-state') {
          if (!options.sidebar) throw new GatewayReadError(503, 'sidebar owner unavailable');
          jsonResponse(response, 200, await options.sidebar.read()); return;
        }
        if (parsed.pathname === '/api/sessions') {
          if (!options.reads) throw new GatewayReadError(503, 'session manager unavailable');
          jsonResponse(response, 200, await options.reads.sessions(controller.signal)); return;
        }
        const preview = /^\/api\/sessions\/([^/]+)\/file-preview$/.exec(parsed.pathname);
        if (preview) {
          if (!options.previews) throw new GatewayReadError(503, 'file preview owner unavailable');
          let key: string; try { key = decodeURIComponent(preview[1]); } catch { throw new GatewayReadError(400, 'invalid session key'); }
          jsonResponse(response, 200, await options.previews.forSession(key, parsed.searchParams, controller.signal)); return;
        }
        const trace = /^\/api\/sessions\/([^/]+)\/webui-thread\/trace-detail$/.exec(parsed.pathname);
        const context = /^\/api\/sessions\/([^/]+)\/context$/.exec(parsed.pathname);
        if (context) {
          if (!options.reads) throw new GatewayReadError(503, 'session manager unavailable');
          let key: string; try { key = decodeURIComponent(context[1]); } catch { throw new GatewayReadError(400, 'invalid session key'); }
          jsonResponse(response, 200, await options.reads.context(key, controller.signal)); return;
        }
        if (trace) {
          if (!options.reads) throw new GatewayReadError(503, 'session manager unavailable');
          let key: string; try { key = decodeURIComponent(trace[1]); } catch { throw new GatewayReadError(400, 'invalid session key'); }
          jsonResponse(response, 200, await options.reads.traceDetail(key, parsed.searchParams, controller.signal)); return;
        }
        const thread = /^\/api\/sessions\/([^/]+)\/webui-thread$/.exec(parsed.pathname);
        if (thread) {
          if (!options.reads) throw new GatewayReadError(503, 'session manager unavailable');
          let key: string; try { key = decodeURIComponent(thread[1]); } catch { throw new GatewayReadError(400, 'invalid session key'); }
          jsonResponse(response, 200, await options.reads.thread(key, parsed.searchParams, controller.signal)); return;
        }
      } finally { response.off('close', abort); }
    }
    jsonResponse(response, 404, { error: 'API route not found' });
  }
  const sockets = bindGatewaySockets(server, credentials, identity, options.chat, options.pilot?.shared ? undefined : options.attachments, options.transcription, options.maximumMessageBytes, options.pilot ? options.webui : undefined, () => options.admission?.paused === true, options.pilot?.shared);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('gateway listener has no TCP address'); }
  url = `http://127.0.0.1:${address.port}`;
  options.settings?.setMcpOAuthCallback(url + mcpOAuthCallbackPath);
  options.settings?.setWebsocketRunning(true);
  return { url, identity, credentials, async close() { closing = true; options.settings?.setWebsocketRunning(false); credentials.clear(); const stopped = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await sockets.close(); server.closeAllConnections(); const resources = await Promise.allSettled([options.chat?.close(), options.sidebar?.drain(), options.workspaces?.drain(), options.attachments?.close(), options.media?.close(), options.localAttachments?.close(), options.skills?.drain(), options.settings?.drain(), options.previews?.close(), options.transcription?.close()]); await stopped; for (const result of resources) if (result.status === 'rejected') throw result.reason; } };
}
