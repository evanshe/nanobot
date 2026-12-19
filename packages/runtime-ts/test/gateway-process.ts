/** Isolated integration launcher, not a production CLI runtime selector. */
import { createInterface } from 'node:readline';
import { object } from '../src/config/decoder.ts';
import type { GatewayRoots } from '../src/gateway/isolation.ts';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
function roots(value: unknown): GatewayRoots {
  if (!object(value) || typeof value.configRoot !== 'string' || typeof value.stateRoot !== 'string' || typeof value.workspaceRoot !== 'string') throw new TypeError('explicit roots are required');
  return { configRoot: value.configRoot, stateRoot: value.stateRoot, workspaceRoot: value.workspaceRoot };
}
async function main(): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity }); const iterator = input[Symbol.asyncIterator]();
  try {
    const first = await iterator.next(); if (first.done) throw new Error('missing isolated development options'); const value: unknown = JSON.parse(first.value);
    if (!object(value) || typeof value.secret !== 'string' || typeof value.version !== 'string' || typeof value.providerBase !== 'string' || typeof value.model !== 'string') throw new TypeError('invalid development options');
    const instance = await startIsolatedDevelopmentGateway({ enabled: value.enabled === true, source: roots(value.source), target: roots(value.target), secret: value.secret, version: value.version, providerBase: value.providerBase, model: value.model, apiKey: typeof value.apiKey === 'string' ? value.apiKey : undefined });
    try {
      process.stdout.write(JSON.stringify({ event: 'listening', url: instance.gateway.url, identity: instance.gateway.identity }) + '\n');
      while (true) { const next = await iterator.next(); if (next.done) break; const command: unknown = JSON.parse(next.value); if (object(command) && command.type === 'shutdown') break; }
    } finally { await instance.close(); }
  } finally { input.close(); }
}
void main().catch(error => { process.stderr.write(String(error instanceof Error ? error.stack : error) + '\n'); process.exitCode = 1; });
