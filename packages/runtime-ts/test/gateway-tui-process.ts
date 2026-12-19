/** Test-only isolated backend/privileged bridge in a separate Node process. */
import { createInterface } from 'node:readline';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { startInternalWebUIBridge } from './gateway-webui-bridge.ts';
async function main(): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity }), iterator = input[Symbol.asyncIterator]();
  try {
    const first = await iterator.next(); if (first.done) throw new Error('missing explicit test options');
    const runtime = await startIsolatedDevelopmentGateway(JSON.parse(first.value));
    try {
      const bridge = await startInternalWebUIBridge(runtime);
      try {
        process.stdout.write(JSON.stringify({ event: 'listening', url: bridge.url, dataUrl: runtime.gateway.url, pid: process.pid }) + '\n');
        while (true) {
          const next = await iterator.next(); if (next.done) break;
          const command = JSON.parse(next.value); if (command.type === 'shutdown') break;
          if (command.type === 'paths') process.stdout.write(JSON.stringify({ event: 'paths', paths: bridge.dataPaths() }) + '\n');
        }
      } finally { await bridge.close(); }
    } finally { await runtime.close(); }
  } finally { input.close(); }
}
void main().catch(error => { process.stderr.write(String(error instanceof Error ? error.stack : error) + '\n'); process.exitCode = 1; });
