import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ToolRegistry, createHttpTool, OutboundNetworkPolicy } from '@nanobot/runtime';

test('HTTP tool enforces network policy and marks extracted content untrusted', async () => {
  let secretHits = 0;
  const server = createServer((request, response) => {
    if (request.url === '/redirect') { response.writeHead(302, { location: '/plain' }); response.end(); }
    else if (request.url === '/blocked') { response.writeHead(302, { location: 'http://169.254.169.254/' }); response.end(); }
    else if (request.url === '/html') { response.setHeader('content-type', 'text/html'); response.end('<!doctype html><html><head><title>Synthetic article</title></head><body><article><h1>Title</h1><p>Controlled content.</p><script>secret()</script></article></body></html>'); }
    else if (request.url === '/secret') { secretHits++; response.end('never'); }
    else if (request.url === '/slow') { response.writeHead(200); response.write('partial'); }
    else { response.setHeader('content-type', 'text/plain; charset=utf-8'); response.end('Synthetic 北京 content.'); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string'); const rootUrl = `http://127.0.0.1:${address.port}`;
  const registry = new ToolRegistry([createHttpTool({ policy: new OutboundNetworkPolicy({ allowedCidrs: ['127.0.0.1/32'] }) })]);
  const denied = new ToolRegistry([createHttpTool()]), signal = new AbortController().signal;
  try {
    const result = await registry.execute('web_fetch', { url: `${rootUrl}/plain` }, signal); assert.equal(result.status, 'ok');
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const python = await promisify(execFile)(process.env.NANOBOT_TEST_PYTHON ?? `${root}.venv/bin/python`, ['-c', 'import asyncio,sys;from nanobot.security.network import configure_ssrf_whitelist;from nanobot.agent.tools.web import WebFetchTool;from nanobot.agent.tools.web_config import WebFetchConfig;configure_ssrf_whitelist(["127.0.0.1/32"]);print(asyncio.run(WebFetchTool(config=WebFetchConfig(use_jina_reader=False)).execute(sys.argv[1])))', `${rootUrl}/plain`], { cwd: root, env: { ...process.env, PYTHONPATH: root, HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '*' } });
    assert.deepEqual(JSON.parse(String(result.content)), JSON.parse(python.stdout));
    assert.equal(JSON.parse(String((await registry.execute('web_fetch', { url: `${rootUrl}/redirect` }, signal)).content)).finalUrl, `${rootUrl}/plain`);
    const html = await registry.execute('web_fetch', { url: `${rootUrl}/html` }, signal);
    assert.equal(html.status, 'ok'); const extracted = JSON.parse(String(html.content)); assert.equal(extracted.untrusted, true); assert.match(extracted.text, /Controlled content/); assert.ok(!extracted.text.includes('secret()'));
    assert.equal((await registry.execute('web_fetch', { url: `${rootUrl}/blocked` }, signal)).status, 'error');
    assert.equal((await denied.execute('web_fetch', { url: `${rootUrl}/secret` }, signal)).status, 'error'); assert.equal(secretHits, 0);
    const work = registry.execute('web_fetch', { url: `${rootUrl}/slow` }, signal); void work.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 20)); await registry.close(); await assert.rejects(work, /closed/);
  } finally { await registry.close(); await denied.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
