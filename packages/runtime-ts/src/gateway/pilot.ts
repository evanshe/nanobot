/** Installed foreground entry. Source development composition cannot activate it. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GatewayPilotAdmission } from './pilot-admission.ts';
import { startIsolatedDevelopmentGateway } from './development.ts';
import { object } from '../config/decoder.ts';
import cliMetadata from './settings-cli-brands.json' with { type: 'json' };
const input: Buffer[] = []; let length = 0;
for await (const chunk of process.stdin) { length += chunk.length; if (length > 65536) throw new Error('installation observation exceeds capacity'); input.push(chunk); }
const admission = await GatewayPilotAdmission.open(process.argv[2], JSON.parse(Buffer.concat(input).toString('utf8')));
const config: unknown = JSON.parse(await readFile(join(admission.target.configRoot, 'config.json'), 'utf8'));
if (!object(config) || !object(config.channels) || !object(config.channels.websocket) || typeof config.channels.websocket.tokenIssueSecret !== 'string') throw new Error('private pilot authentication configuration required');
const port = process.argv[3] === undefined ? 0 : Number(process.argv[3]);
const runtime = await startIsolatedDevelopmentGateway({ enabled: true, pilot: admission, source: admission.source, target: admission.target, installation: admission.installation, localAssets: admission.assets, releaseMetadata: { channelRoot: admission.installationRoot, allowedOrigins: admission.services.httpOrigins }, cliCatalog: { sources: cliMetadata.catalog_sources.map(source => String(source[1])), allowedOrigins: admission.services.httpOrigins }, marketplace: { allowedOrigins: admission.services.httpOrigins }, localResources: { pythonExecutable: admission.pythonExecutable, script: join(admission.installationRoot, 'python/nanobot/cli/typescript_resources.py'), gatewayId: '' }, secret: config.channels.websocket.tokenIssueSecret, version: admission.version, providerBase: admission.services.providers[0].providerBase, apiKey: admission.services.providers[0].apiKey, additionalProviders: admission.services.providers.slice(1), model: admission.model, scopedFileTools: true, scopedExecTools: true, scopedHttpTools: true, port });
console.log(JSON.stringify({ ready: true, runtime: 'typescript', url: runtime.gateway.url, terminal: runtime.gateway.identity, profile: admission.profile }));
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { if (stopping) return; stopping = true; void runtime.close().then(() => { console.log(JSON.stringify({ stopped: signal })); process.exit(0); }, error => { console.error(error); process.exit(1); }); });
