import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OutboundNetworkPolicy, ScopedHttpClient, UnsafeUrlError, RedirectLimitError } from '../src/index.ts';

test('outbound policy blocks mixed DNS, mapped private addresses and malformed URLs', async () => {
  const policy = new OutboundNetworkPolicy({ resolver: async () => ['8.8.8.8', '10.0.0.1'] });
  for (const url of ['http://example.test', 'http://[::ffff:7f00:1]', 'http://169.254.169.254', 'http://100.64.0.1', 'file:///tmp/a', 'http://example.test/\n']) {
    await assert.rejects(policy.resolveTarget(url), UnsafeUrlError);
  }
  assert.equal((await new OutboundNetworkPolicy({ allowedCidrs: ['10.0.0.0/8'] }).resolveTarget('http://10.2.3.4')).addresses[0], '10.2.3.4');
  await assert.rejects(new OutboundNetworkPolicy({ resolver: async () => ['127.0.0.1'] }).resolveTarget('http://public.test', { allowLoopback: true }), UnsafeUrlError);
  assert.equal((await new OutboundNetworkPolicy({ resolver: async () => ['127.0.0.1'] }).resolveTarget('http://localhost', { allowLoopback: true })).addresses[0], '127.0.0.1');
});

test('HTTP pins DNS, checks redirects, bounds bodies and settles cancellation', async () => {
  let hits = 0;
  const server = createServer((request, response) => {
    hits++;
    if (request.url === '/redirect') { response.writeHead(302, { location: '/final' }); response.end(); }
    else if (request.url === '/blocked') { response.writeHead(302, { location: 'http://169.254.169.254/' }); response.end(); }
    else if (request.url === '/loop') { response.writeHead(302, { location: '/loop' }); response.end(); }
    else if (request.url === '/slow') { response.writeHead(200); response.write('partial'); }
    else response.end('synthetic');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  let resolutions = 0;
  const client = new ScopedHttpClient(new OutboundNetworkPolicy({ allowedCidrs: ['127.0.0.1/32'], resolver: async () => { resolutions++; return ['127.0.0.1']; } }));
  const root = `http://synthetic.test:${address.port}`;
  try {
    const result = await client.get(`${root}/redirect`);
    assert.equal(result.body.toString(), 'synthetic');
    assert.equal(result.chain.length, 2);
    assert.equal(resolutions, 2);
    const before = hits;
    await assert.rejects(client.get(`${root}/blocked`), UnsafeUrlError);
    assert.equal(hits, before + 1);
    await assert.rejects(client.get(`${root}/loop`), RedirectLimitError);
    await assert.rejects(client.get(`${root}/final`, { maxBytes: 3 }), /byte budget/);
    await assert.rejects(client.get(`${root}/slow`, { timeoutMs: 30 }));
    const controller = new AbortController();
    const work = client.get(`${root}/slow`, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(work);
    const pending = client.get(`${root}/slow`);
    setTimeout(() => client.close(), 20);
    await assert.rejects(pending);
    await assert.rejects(client.get(root), /closed/);
  } finally { client.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('synthetic URL/DNS policy decisions match the public Python oracle', async () => {
  const cases = ['0.0.0.1', '10.1.1.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '::', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '8.8.8.8', '192.0.2.1', '2001:db8::1'].flatMap(address => [
    { url: 'http://synthetic.test', addresses: [address], allowed: [] as string[], loopback: false },
    { url: 'http://synthetic.test', addresses: [address], allowed: [address], loopback: false },
  ]);
  cases.push({ url: 'http://localhost', addresses: ['127.0.0.1'], allowed: [], loopback: true }, { url: 'http://synthetic.test', addresses: ['8.8.8.8', '127.0.0.1'], allowed: [], loopback: false });
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const result = spawnSync(process.env.NANOBOT_TEST_PYTHON ?? `${root}.venv/bin/python`, [fileURLToPath(new URL('./network-policy-reference.py', import.meta.url))], { cwd: root, env: { ...process.env, PYTHONPATH: root }, input: JSON.stringify(cases), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const actual = [];
  for (const item of cases) {
    try { await new OutboundNetworkPolicy({ allowedCidrs: item.allowed, resolver: async () => item.addresses }).resolveTarget(item.url, { allowLoopback: item.loopback }); actual.push(true); }
    catch (error) { assert.ok(error instanceof UnsafeUrlError); actual.push(false); }
  }
  assert.deepEqual(actual, JSON.parse(result.stdout));
});

test('invalid CIDRs do not open private ranges; DNS cancellation and deadlines do not await resolver', async () => {
  for (const cidr of ['10.0.0.1/', '10.0.0.1/ ', '10.0.0.1/-0', '::1/']) {
    await assert.rejects(new OutboundNetworkPolicy({ allowedCidrs: [cidr] }).resolveTarget('http://10.0.0.1'), UnsafeUrlError);
  }
  await assert.rejects(new OutboundNetworkPolicy({ allowedCidrs: ['::ffff:127.0.0.1/128'] }).resolveTarget('http://[::ffff:127.0.0.1]'), UnsafeUrlError);
  assert.equal((await new OutboundNetworkPolicy({ allowedCidrs: ['127.0.0.1/32'] }).resolveTarget('http://[::ffff:127.0.0.1]')).addresses.length, 1);
  await assert.rejects(new OutboundNetworkPolicy({ allowedCidrs: ['fc00::/8'] }).resolveTarget('http://[fd00::1]'), UnsafeUrlError);
  assert.equal((await new OutboundNetworkPolicy({ allowedCidrs: ['fc00::/8'] }).resolveTarget('http://[fc00::1]')).addresses.length, 1);
  let finish!: (value: string[]) => void;
  const pending = new Promise<string[]>(resolve => { finish = resolve; });
  const client = new ScopedHttpClient(new OutboundNetworkPolicy({ resolver: () => pending }));
  // Keep the test loop alive while the unref'ed native timeout waits on synthetic DNS.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(client.get('http://synthetic.test', { timeoutMs: 20 }), /timeout/i);
    const controller = new AbortController();
    const work = client.get('http://synthetic.test', { signal: controller.signal });
    controller.abort(new Error('cancel DNS'));
    await assert.rejects(work, /cancel DNS/);
    const closing = client.get('http://synthetic.test'); client.close();
    await assert.rejects(closing, /closed/);
    finish(['127.0.0.1']);
  } finally { clearInterval(keepAlive); client.close(); }
});
