import { localGatewayBrowser, localGatewayResources } from '../src/gateway/local-browser.ts';
/** Test-only WebUI transport: authenticates real credentials and composes internal owners. */
import { createServer, request as proxyRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { object } from '../src/config/decoder.ts';
import { GatewayReadError } from '../src/gateway/reads.ts';
import type { ChatPeer } from '../src/gateway/chat.ts';
import type { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
export async function startInternalWebUIBridge(runtime: Awaited<ReturnType<typeof startIsolatedDevelopmentGateway>>) {
  let url = '', closed = false, upgradesPaused = false; const observed = new Set<string>(); const disconnects = new Set<Promise<void>>(), sockets = new WebSocketServer({ noServer: true, maxPayload: runtime.internal.maximumMessageBytes, perMessageDeflate: false });
  const server = createServer((incoming, outgoing) => {
    const target = new URL(runtime.gateway.url), path = new URL(incoming.url ?? '/', 'http://fixture.invalid'); target.pathname = path.pathname; target.search = path.search; observed.add(path.pathname);
    const upstream = proxyRequest(target, { method: incoming.method, headers: { ...incoming.headers, host: target.host } }, response => {
      if (path.pathname === '/webui/bootstrap' && response.statusCode === 200) {
        void (async () => { const parts: Buffer[] = []; let size = 0; for await (const data of response) { size += data.length; if (size > 32768) throw new Error('bootstrap fixture limit'); parts.push(data); } const boot = JSON.parse(Buffer.concat(parts).toString()), body = JSON.stringify({ ...boot, ws_url: url.replace('http:', 'ws:') + '/ws' }); const headers = { ...response.headers, 'content-length': Buffer.byteLength(body) }; delete headers['transfer-encoding']; outgoing.writeHead(200, headers); outgoing.end(body); })().catch(() => { outgoing.destroy(); });
      } else { outgoing.writeHead(response.statusCode ?? 502, response.headers); response.pipe(outgoing); }
    }); upstream.on('error', () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(); }); incoming.pipe(upstream); outgoing.once('close', () => { if (!outgoing.writableFinished) upstream.destroy(); });
  });
  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => {}); const parsed = new URL(request.url ?? '/', 'http://fixture.invalid'), deny = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (closed || upgradesPaused) { deny('503 Service Unavailable'); return; } if (parsed.pathname !== '/ws') { deny('404 Not Found'); return; }
    const protocol = parsed.searchParams.getAll('terminal_protocol'), instances = parsed.searchParams.getAll('terminal_instance'); if (protocol.length && (protocol.length !== 1 || protocol[0] !== '1' || instances.length !== 1 || instances[0] !== runtime.gateway.identity.gatewayId)) { deny('409 Conflict'); return; }
    const tokens = parsed.searchParams.getAll('token'), audience = tokens.length === 1 ? runtime.gateway.credentials.take(tokens[0]) : null; if (!audience) { deny('401 Unauthorized'); return; } if (audience !== 'webui') { deny('403 Forbidden'); return; }
    sockets.handleUpgrade(request, socket, head, connection => {
      connection.on('error', () => {}); const fallback = randomUUID(), peer: ChatPeer = { send(frame) { if (connection.readyState === WebSocket.OPEN) { if (connection.bufferedAmount > 2 * 1024 * 1024) connection.terminate(); else connection.send(JSON.stringify(frame)); } } };
      runtime.internal.webui.connect(true, peer); const upload = runtime.internal.attachments.issue(peer); peer.send({ event: 'ready', chat_id: fallback, client_id: 'internal-webui-fixture', upload, ...(protocol.length ? { terminal: runtime.gateway.identity } : {}) });
      connection.on('message', (bytes, binary) => { if (binary) { connection.close(1003); return; } let frame: unknown; try { frame = JSON.parse(bytes.toString()); } catch { peer.send({ event: 'error', detail: 'invalid JSON envelope' }); return; } if (!object(frame)) { peer.send({ event: 'error', detail: 'invalid JSON envelope' }); return; }
        void runtime.internal.webui.dispatch(true, peer, 'internal-webui-fixture', fallback, frame, { localBrowser: localGatewayBrowser(request), localResources: localGatewayResources(request) }).catch(error => peer.send({ event: 'error', detail: error instanceof GatewayReadError ? error.message : 'internal WebUI failed', ...(typeof frame.request_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(frame.request_id) ? { request_id: frame.request_id } : {}), ...(typeof frame.turn_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(frame.turn_id) ? { turn_id: frame.turn_id } : {}) }));
      });
      connection.once('close', () => { const task = Promise.all([runtime.internal.webui.disconnect(peer), runtime.internal.attachments.revoke(peer)]).then(() => {}); disconnects.add(task); void task.finally(() => disconnects.delete(task)).catch(() => {}); });
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); }); const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing bridge address'); url = `http://127.0.0.1:${address.port}`;
  return { url, dataPaths() { return [...observed]; }, pauseForMissedStream() {
    upgradesPaused = true;
    for (const connection of sockets.clients) connection.close(1012, 'synthetic missed-stream reconnect');
    return () => { upgradesPaused = false; };
  }, async close() { closed = true; const stopped = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); for (const connection of sockets.clients) connection.terminate(); await new Promise<void>(resolve => sockets.close(() => resolve())); await Promise.allSettled([...disconnects]); server.closeAllConnections(); await stopped; } };
}
