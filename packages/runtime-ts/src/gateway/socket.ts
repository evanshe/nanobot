import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { GatewayCredentials } from './auth.ts';
import type { GatewayIdentity } from './http.ts';

/** Loopback development transport. No WebUI mutation authority is granted by ready. */
export function bindGatewaySockets(server: Server, credentials: GatewayCredentials, identity: GatewayIdentity): { close(): Promise<void> } {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://gateway.invalid');
    const reject = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (url.pathname !== '/ws') { reject('404 Not Found'); return; }
    const tokens = url.searchParams.getAll('token');
    // Credentials are single use even if the subsequent RFC6455 handshake fails.
    const audience = tokens.length === 1 ? credentials.take(tokens[0]) : null;
    if (!audience) { reject('401 Unauthorized'); return; }
    sockets.handleUpgrade(request, socket, head, connection => {
      connection.on('error', () => {});
      const raw = url.searchParams.get('client_id')?.trim();
      const client = raw ? raw.slice(0, 128) : `anon-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
      connection.send(JSON.stringify({ event: 'ready', chat_id: randomUUID(), client_id: client, ...(url.searchParams.get('terminal_protocol') === '1' ? { terminal: identity } : {}) }));
      connection.on('message', (data, binary) => {
        if (binary) { connection.close(1003, 'JSON text frames required'); return; }
        let value: unknown;
        try { value = JSON.parse(data.toString()); } catch { connection.send(JSON.stringify({ event: 'error', detail: 'invalid JSON envelope' })); return; }
        if (!value || typeof value !== 'object' || Array.isArray(value)) { connection.send(JSON.stringify({ event: 'error', detail: 'invalid JSON envelope' })); return; }
        connection.send(JSON.stringify({ event: 'error', detail: 'gateway action is not implemented' }));
      });
    });
  });
  return { async close() {
    // Termination is bounded even when a peer never acknowledges the close frame.
    for (const connection of sockets.clients) { if (connection.readyState === WebSocket.OPEN) connection.close(1001, 'gateway shutdown'); connection.terminate(); }
    await new Promise<void>(resolve => sockets.close(() => resolve()));
  } };
}
