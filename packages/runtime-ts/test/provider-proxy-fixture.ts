import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

/** Only forwards to the single synthetic provider socket registered by the fixture. */
export async function providerProxyFixture(target: string) {
  const paths: { method: string; path: string; upgrade: boolean }[] = [], upgrades = new Set<Duplex>();
  const root = new URL(target);
  function upstream(incoming: IncomingMessage, upgrade: boolean) {
    const url = new URL(incoming.url!, root);
    if (url.protocol === 'ws:') url.protocol = 'http:';
    assert.equal(url.origin, root.origin);
    const headers: IncomingHttpHeaders = { ...incoming.headers, host: root.host };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    paths.push({ method: incoming.method!, path: url.pathname, upgrade });
    return request(url, { method: incoming.method, headers, agent: false });
  }
  const server = createServer((incoming, response) => {
    let backend;
    try { backend = upstream(incoming, false); }
    catch { response.writeHead(403); response.end(); return; }
    backend.on('response', data => { response.writeHead(data.statusCode ?? 502, data.headers); data.pipe(response); });
    backend.on('error', error => response.destroy(error));
    response.on('close', () => { if (!response.writableEnded) backend.destroy(); });
    incoming.pipe(backend);
  });
  server.on('upgrade', (incoming, socket, head) => {
    let backend;
    try { backend = upstream(incoming, true); } catch { socket.destroy(); return; }
    upgrades.add(socket);
    socket.once('close', () => { upgrades.delete(socket); backend.destroy(); });
    backend.once('error', () => socket.destroy());
    backend.once('response', response => { response.resume(); socket.end(`HTTP/1.1 ${response.statusCode ?? 502} Rejected\r\nConnection: close\r\n\r\n`); });
    backend.once('upgrade', (response, remote, remaining) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\n' + response.rawHeaders.reduce((lines, value, index, headers) => index % 2 ? lines : lines + value + ': ' + headers[index + 1] + '\r\n', '') + '\r\n');
      if (remaining.length) socket.write(remaining);
      if (head.length) remote.write(head);
      socket.once('close', () => remote.destroy());
      remote.once('close', () => socket.destroy());
      remote.once('error', () => socket.destroy());
      socket.once('error', () => remote.destroy());
      remote.pipe(socket).pipe(remote);
    });
    backend.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    url: `http://127.0.0.1:${address.port}`, paths,
    async close() {
      if (!server.listening) return;
      for (const connection of upgrades) connection.destroy();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
