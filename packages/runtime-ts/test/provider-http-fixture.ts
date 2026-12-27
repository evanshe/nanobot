import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type { ChatResponse } from '@nanobot/runtime';
import type { ConfigObject } from '../src/config/decoder.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
export async function pythonReference(input: object): Promise<{ response: ChatResponse; transient?: boolean; thinking_blocks?: ConfigObject[]; bedrock_requests?: ConfigObject[]; argument_json?: string[]; local_endpoints?: boolean[]; content: string[]; thinking: string[]; tools: object[] }> {
  const home = await mkdtemp(join(tmpdir(), 'nanobot-provider-reference-'));
  try {
    const executable = process.env.NANOBOT_TEST_PYTHON ?? join(root, '.venv/bin/python');
    const child = spawn(executable, [fileURLToPath(new URL('./provider-reference.py', import.meta.url))], {
      cwd: root,
      env: { HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', PYTHONPATH: root },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.stdin.end(JSON.stringify(input));
    const [code] = await once(child, 'close');
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout);
  } finally { await rm(home, { recursive: true, force: true }); }
}
export async function stub(run: (base: string, requests: { path: string; headers: IncomingMessage['headers']; body: unknown }[]) => Promise<void>, respond: (response: ServerResponse, body: Record<string, unknown>) => void | Promise<void>) {
  const requests: { path: string; headers: IncomingMessage['headers']; body: unknown }[] = [];
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw); requests.push({ path: request.url!, headers: request.headers, body });
    await respond(response, body);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
  try { await run(`http://127.0.0.1:${address.port}/v1`, requests); } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}
