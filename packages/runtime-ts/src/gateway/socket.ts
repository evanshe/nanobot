import { localGatewayBrowser, localGatewayResources } from './local-browser.ts';
import type { GatewayWebUI } from './webui.ts';
import type { GatewayTranscription } from './transcription.ts';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { GatewayCredentials } from './auth.ts';
import type { GatewayIdentity } from './http.ts';
import type { GatewayAttachments } from './attachments.ts';
import type { GatewayChat, ChatPeer } from './chat.ts';
import { GatewayReadError } from './reads.ts';
import { object } from '../config/decoder.ts';

function sharedProfileFrame(value: Record<string, unknown>): boolean {
  if (value.type === 'attach' || value.type === 'new_chat') return value.workspace_scope === undefined;
  return (value.type === 'message' || value.type === undefined) && typeof value.content === 'string' &&
    !value.content.trimStart().startsWith('/') &&
    Object.keys(value).every(key => ['type', 'content', 'chat_id', 'turn_id', 'webui', 'locale'].includes(key));
}

/** Authenticated loopback transport; WebUI authority comes only from the composed owner. */
export function bindGatewaySockets(server: Server, credentials: GatewayCredentials, identity: GatewayIdentity, chat?: GatewayChat, attachments?: GatewayAttachments, transcription?: GatewayTranscription, maximumMessageBytes = 1024 * 1024, webui?: GatewayWebUI, paused?: () => boolean, sharedProfile = false): { close(): Promise<void> } {
  if (!Number.isSafeInteger(maximumMessageBytes) || maximumMessageBytes < 1024 || maximumMessageBytes > 41943040) throw new RangeError('invalid WebSocket message limit');
  let closed = false;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: maximumMessageBytes, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => {});
    const url = new URL(request.url ?? '/', 'http://gateway.invalid');
    const reject = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (closed || paused?.()) { reject('503 Service Unavailable'); return; }
    if (url.pathname !== '/ws') { reject('404 Not Found'); return; }
    const protocols = url.searchParams.getAll('terminal_protocol'), instances = url.searchParams.getAll('terminal_instance');
    if (protocols.length && (protocols.length !== 1 || protocols[0] !== '1' || instances.length !== 1 || instances[0] !== identity.gatewayId)) { reject('409 Conflict'); return; }
    const tokens = url.searchParams.getAll('token');
    // Credentials are single use even if the subsequent RFC6455 handshake fails.
    const audience = tokens.length === 1 ? credentials.take(tokens[0]) : null;
    if (!audience) { reject('401 Unauthorized'); return; }
    sockets.handleUpgrade(request, socket, head, connection => {
      connection.on('error', () => {});
      const raw = url.searchParams.get('client_id')?.trim();
      const client = raw ? raw.slice(0, 128) : `anon-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const fallback = randomUUID();
      const peer: ChatPeer = { send(frame) { if (connection.readyState !== WebSocket.OPEN) return; if (connection.bufferedAmount > 2 * 1024 * 1024) { connection.terminate(); return; } connection.send(JSON.stringify(frame)); } };
      let upload: { path: string; token: string } | undefined;
      try { upload = attachments?.issue(peer); } catch { connection.close(1013, 'upload capability unavailable'); return; }
      peer.send({ ...(upload ? { upload } : {}), event: 'ready', chat_id: fallback, client_id: client, ...(url.searchParams.get('terminal_protocol') === '1' ? { terminal: identity } : {}) });
      if (audience === 'webui' && webui) webui.connect(true, peer);
      if (audience === 'client') chat?.attach(peer, fallback);
      connection.once('close', () => { if (audience === 'webui') void webui?.disconnect(peer).catch(() => {}); chat?.detach(peer); void attachments?.revoke(peer).catch(() => {}); void transcription?.disconnect(peer).catch(() => {}); });
      connection.on('message', (data, binary) => {
        if (binary) { connection.close(1003, 'JSON text frames required'); return; }
        let value: unknown;
        try { value = JSON.parse(data.toString()); } catch { connection.send(JSON.stringify({ event: 'error', detail: 'invalid JSON envelope' })); return; }
        if (!object(value)) { peer.send({ event: 'error', detail: 'invalid JSON envelope' }); return; }
        if (sharedProfile && !sharedProfileFrame(value)) {
          peer.send({ event: 'error', detail: 'This action is unavailable during shared runtime cutover' });
          return;
        }
        if (audience === 'webui' && webui) { void webui.dispatch(true, peer, client, fallback, value, { localBrowser: localGatewayBrowser(request), localResources: localGatewayResources(request) }).catch(error => peer.send({ event: 'error', detail: error instanceof GatewayReadError ? error.message : 'gateway WebUI failed', ...(typeof value.request_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.request_id) ? { request_id: value.request_id } : {}), ...(typeof value.turn_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.turn_id) ? { turn_id: value.turn_id } : {}) })); return; }
        if (audience === 'client' && value.type === 'transcribe_audio' && transcription) { void transcription.dispatch(peer, value); return; }
        if (!chat || audience !== 'client') { peer.send({ event: 'error', detail: 'gateway action is not implemented' }); return; }
        void chat.dispatch(peer, client, fallback, value).catch(error => {
          peer.send({ event: 'error', detail: error instanceof GatewayReadError ? error.message : 'gateway chat failed', ...(typeof value.request_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.request_id) ? { request_id: value.request_id } : {}), ...(typeof value.turn_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.turn_id) ? { turn_id: value.turn_id } : {}) });
        });
      });
    });
  });
  return { async close() {
    closed = true;
    // Termination is bounded even when a peer never acknowledges the close frame.
    for (const connection of sockets.clients) { if (connection.readyState === WebSocket.OPEN) connection.close(1001, 'gateway shutdown'); connection.terminate(); }
    await new Promise<void>(resolve => sockets.close(() => resolve()));
  } };
}
