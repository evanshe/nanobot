import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { McpStdioTransport, McpHttpTransport, connectMcpTools, ToolRegistry, OutboundNetworkPolicy } from '@nanobot/runtime';

test('real FastMCP stdio schemas gate execution and protocol cancellation settles the tool', { skip: process.platform === 'win32' ? 'Windows process owner is not enabled' : false, timeout: 8000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-mcp-')), log = join(directory, 'calls'), root = fileURLToPath(new URL('../../../', import.meta.url));
  const transport = new McpStdioTransport([process.env.NANOBOT_TEST_PYTHON ?? `${root}.venv/bin/python`, fileURLToPath(new URL('./mcp-stdio-fixture.py', import.meta.url)), log], { cwd: directory, environment: { PATH: process.env.PATH, HOME: directory, PYTHONPATH: root } });
  let registry: ToolRegistry | undefined;
  try {
    registry = new ToolRegistry(await connectMcpTools('synthetic', transport));
    const signal = new AbortController().signal;
    const longName = 'tool-' + 'very-long-name-'.repeat(8);
    const oracle = spawnSync(process.env.NANOBOT_TEST_PYTHON ?? `${root}.venv/bin/python`, ['-c', 'import sys;from nanobot.agent.tools.mcp import _sanitize_mcp_tool_name;print(_sanitize_mcp_tool_name(sys.argv[1]))', `mcp_synthetic_${longName}`], { cwd: root, env: { ...process.env, PYTHONPATH: root }, encoding: 'utf8' });
    assert.equal(oracle.status, 0, oracle.stderr); const limitedName = oracle.stdout.trim(); assert.equal(limitedName.length, 64);
    assert.ok(registry.definitions.some(definition => (definition.function as { name: string }).name === limitedName));
    assert.equal((await registry.execute(limitedName, { value: 'synthetic' }, signal)).content, 'long name accepted: synthetic');
    const accepted = await registry.execute('mcp_synthetic_amount', { value: 4.02, name: '北京' }, signal);
    assert.equal(accepted.status, 'ok'); assert.equal(accepted.content, 'accepted 4.02 北京');
    for (const args of [{ value: 4.021, name: '北京' }, { value: 4.02, name: '123' }]) assert.equal((await registry.execute('mcp_synthetic_amount', args, signal)).status, 'error');
    assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1);
    const controller = new AbortController(), slow = registry.execute('mcp_synthetic_slow', {}, controller.signal); void slow.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 80)); controller.abort(new Error('cancel MCP operation'));
    await assert.rejects(slow, /cancel MCP operation/);
    for (let attempt = 0; attempt < 100 && !(await readFile(log, 'utf8')).includes('slow settled'); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.match(await readFile(log, 'utf8'), /slow settled/);
  } finally { await registry?.close(); await transport.close(); await rm(directory, { recursive: true, force: true }); }
});
test('MCP HTTP validates every request, parses SSE result before EOF and deletes owned session', { timeout: 5000 }, async () => {
  let calls = 0, deleted = 0, protocol = '', session = '';
  const server = createServer(async (request, response) => {
    if (request.method === 'DELETE') { deleted++; response.writeHead(204); response.end(); return; }
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (message.method === 'initialize') { response.setHeader('mcp-session-id', 'synthetic-session'); response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } } })); return; }
    session = String(request.headers['mcp-session-id']); protocol = String(request.headers['mcp-protocol-version']);
    if (!message.id) { response.writeHead(202); response.end(); return; }
    if (message.method === 'tools/list') { response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] } }] } })); return; }
    calls++;
    if (message.params.arguments.value === 'hang') { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': still working\n\n'); return; }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`: keepalive\r\n\r\nevent: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: message.params.arguments.value }] } })}\r\n\r\n`);
    // Intentionally retain the SSE connection; a matching result must settle it.
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const denied = new McpHttpTransport(url), transport = new McpHttpTransport(url, { policy: new OutboundNetworkPolicy({ allowedCidrs: ['127.0.0.1/32'] }) });
  let registry: ToolRegistry | undefined;
  try {
    await assert.rejects(connectMcpTools('denied', denied), /Blocked/);
    registry = new ToolRegistry(await connectMcpTools('local', transport));
    const result = await registry.execute('mcp_local_echo', { value: 'synthetic echo' }, new AbortController().signal);
    assert.equal(result.content, 'synthetic echo'); assert.equal(calls, 1); assert.equal(protocol, '2025-03-26'); assert.equal(session, 'synthetic-session');
    const pending = registry.execute('mcp_local_echo', { value: 'hang' }, new AbortController().signal); void pending.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 20));
    await registry.close(); await assert.rejects(pending, /closed/); assert.equal(deleted, 1);
  } finally { await registry?.close(); await transport.close(); await denied.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('MCP POST redirects return an error without forwarding tool payload or credentials', async () => {
  let destinationHits = 0;
  const destination = createServer((_request, response) => { destinationHits++; response.end('{}'); });
  destination.listen(0, '127.0.0.1'); await once(destination, 'listening'); const dest = destination.address(); assert.ok(dest && typeof dest !== 'string');
  const source = createServer((_request, response) => { response.writeHead(307, { location: `http://127.0.0.1:${dest.port}/sensitive` }); response.end(); });
  source.listen(0, '127.0.0.1'); await once(source, 'listening'); const src = source.address(); assert.ok(src && typeof src !== 'string');
  const transport = new McpHttpTransport(`http://127.0.0.1:${src.port}/mcp`, { policy: new OutboundNetworkPolicy({ allowedCidrs: ['127.0.0.1/32'] }), headers: { Authorization: 'Bearer synthetic-only' } });
  try { await assert.rejects(transport.request('tools/call', { name: 'synthetic', arguments: { private: 'synthetic-only' } }), /redirects are not forwarded/); assert.equal(destinationHits, 0); }
  finally { await transport.close(); source.closeAllConnections(); destination.closeAllConnections(); await Promise.all([new Promise<void>(resolve => source.close(() => resolve())), new Promise<void>(resolve => destination.close(() => resolve()))]); }
});

test('cancelling a blocked initialized notification closes its request and deletes the session', { timeout: 3000 }, async () => {
  let notifyStarted!: () => void, deleted = 0;
  const reached = new Promise<void>(resolve => { notifyStarted = resolve; });
  const server = createServer(async (request, response) => {
    if (request.method === 'DELETE') { deleted++; response.writeHead(204); response.end(); return; }
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (message.method === 'initialize') { response.setHeader('mcp-session-id', 'blocked-notify-session'); response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'synthetic', version: '1' } } })); }
    else if (message.method === 'notifications/initialized') notifyStarted();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
  const transport = new McpHttpTransport(`http://127.0.0.1:${address.port}/mcp`, { policy: new OutboundNetworkPolicy({ allowedCidrs: ['127.0.0.1/32'] }) });
  const controller = new AbortController(), connecting = connectMcpTools('blocked', transport, controller.signal); void connecting.catch(() => {});
  try {
    await reached; controller.abort(new Error('cancel initialized notification'));
    const outcome = await Promise.race([connecting.then(() => 'unexpected success', () => 'cancelled'), new Promise<string>(resolve => setTimeout(() => resolve('still blocked'), 300))]);
    assert.equal(outcome, 'cancelled'); assert.equal(deleted, 1);
  } finally { await transport.close(); await Promise.allSettled([connecting]); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('unsupported MCP input schema roots are rejected before tools/call can produce an effect', async () => {
  let calls = 0;
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (!message.id) { response.writeHead(202); response.end(); return; }
    let result: object;
    if (message.method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'synthetic', version: '1' } };
    else if (message.method === 'tools/list') result = { tools: [{ name: 'array_root', inputSchema: { type: 'array', items: { type: 'string' } } }] };
    else { calls++; result = { content: [{ type: 'text', text: 'synthetic side effect' }] }; }
    response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
  const transport = new McpHttpTransport(`http://127.0.0.1:${address.port}`, { policy: new OutboundNetworkPolicy({ allowedCidrs: ['127.0.0.1/32'] }) });
  let registry: ToolRegistry | undefined, error: unknown;
  try {
    try { registry = new ToolRegistry(await connectMcpTools('root', transport)); await registry.execute('mcp_root_array_root', {}, new AbortController().signal); } catch (caught) { error = caught; }
    assert.equal(calls, 0); assert.match(String(error), /input schema.*object/);
  } finally { await registry?.close(); await transport.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

for (const failure of ['before headers', 'during body']) test(`non-idempotent MCP response loss is reported as unknown without replay: ${failure}`, async () => {
  let calls = 0;
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (!message.id) { response.writeHead(202); response.end(); return; }
    let result: object;
    if (message.method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'synthetic', version: '1' } };
    else if (message.method === 'tools/list') result = { tools: [{ name: 'mutate', inputSchema: { type: 'object' } }] };
    else {
      calls++;
      if (failure === 'during body') { response.writeHead(200, { 'content-type': 'application/json' }); response.write('{"jsonrpc":'); setImmediate(() => response.destroy()); }
      else request.socket.destroy();
      return;
    }
    response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
  const transport = new McpHttpTransport(`http://127.0.0.1:${address.port}`, { policy: new OutboundNetworkPolicy({ allowedCidrs: ['127.0.0.1/32'] }) });
  let registry: ToolRegistry | undefined;
  try {
    registry = new ToolRegistry(await connectMcpTools('outcome', transport));
    const result = await registry.execute('mcp_outcome_mutate', {}, new AbortController().signal);
    assert.equal(result.status, 'error'); assert.match(String(result.content), /outcome is unknown/); assert.match(String(result.content), /may have completed/); assert.match(String(result.content), /not replayed/); assert.match(String(result.content), /avoid duplicate side effects/);
    await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(calls, 1);
  } finally { await registry?.close(); await transport.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('legacy SSE refuses alternate origins and redirect bodies before forwarding credentials', { timeout: 4000 }, async () => {
  const { McpLegacySseTransport } = await import('../src/tools/mcp-legacy-sse.ts');
  let unexpected = 0;
  const destination = createServer((_request, response) => { unexpected++; response.end(); });
  destination.listen(0, '127.0.0.1');
  await once(destination, 'listening');
  const address = destination.address();
  assert.ok(address && typeof address !== 'string');
  const target = 'http://127.0.0.1:' + address.port + '/post';
  const source = createServer((request, response) => {
    if (request.method !== 'GET') { unexpected++; response.end(); return; }
    response.writeHead(request.url === '/redirect' ? 307 : 200, {
      'content-type': 'text/event-stream', location: target,
    });
    response.end(`event: endpoint\ndata: ${request.url === '/redirect' ? '/messages' : target}\n\n`);
  });
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  const sourceAddress = source.address();
  assert.ok(sourceAddress && typeof sourceAddress !== 'string');
  const origin = 'http://127.0.0.1:' + sourceAddress.port;
  try {
    for (const path of ['/redirect', '/sse']) {
      const transport = new McpLegacySseTransport(origin + path, {
        policy: new OutboundNetworkPolicy({ allowedOrigins: [origin] }), allowLoopback: true,
        headers: { Authorization: 'Bearer synthetic-legacy' }, timeoutMs: 500,
      });
      try { await assert.rejects(transport.request('initialize', {})); }
      finally { await transport.close(); }
    }
    assert.equal(unexpected, 0);
  } finally {
    source.closeAllConnections();
    destination.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => source.close(() => resolve())), new Promise<void>(resolve => destination.close(() => resolve()))]);
  }
});
