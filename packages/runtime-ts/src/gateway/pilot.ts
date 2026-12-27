/** Installed foreground entry. Source development composition cannot activate it. */
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { GatewayPilotAdmission } from './pilot-admission.ts';
import { startIsolatedDevelopmentGateway } from './development.ts';
import { object } from '../config/decoder.ts';
import { gatewayHealthIdentity, startGatewayHealthListener } from './health-listener.ts';
import { RuntimeBusyError, RuntimeMaintenanceError } from '../bus/admission.ts';
import cliMetadata from './settings-cli-brands.json' with { type: 'json' };

// A managed wheel keeps stdin open as a lifetime pipe. The legacy installer
// ends stdin after its one installation observation.
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const control = lines[Symbol.asyncIterator]();
const first = await control.next();
if (first.done || Buffer.byteLength(first.value) > 1024 * 1024) throw new Error('installation observation exceeds capacity');
const bootstrap: unknown = JSON.parse(first.value);
const managed = object(bootstrap) && bootstrap.kind === 'wheel' ? bootstrap : undefined;
const admission = await GatewayPilotAdmission.open(process.argv[2], managed ? managed.observation : bootstrap, managed);
const config: unknown = JSON.parse(await readFile(join(admission.target.configRoot, 'config.json'), 'utf8'));
if (!object(config) || !object(config.channels) || !object(config.channels.websocket) || typeof config.channels.websocket.tokenIssueSecret !== 'string') throw new Error('private pilot authentication configuration required');
const port = managed ? Number(config.channels.websocket.port) : process.argv[3] === undefined ? 0 : Number(process.argv[3]);
let maintenance = managed?.protected === true, ready = false;
const health = managed ? await startGatewayHealthListener({
  host: '127.0.0.1', port: Number(managed.operator_port),
  identity: gatewayHealthIdentity(managed.health, admission.version),
  status: () => ({ ready: maintenance || ready, maintenance, websocket: maintenance ? 'parked' : 'running' }),
}) : undefined;
if (maintenance) {
  const activation = await control.next();
  if (activation.done || String(activation.value).trim() !== 'activate') {
    await health?.close();
    process.exit(0);
  }
}
const runtime = await startIsolatedDevelopmentGateway({
  enabled: true, pilot: admission, source: admission.source, target: admission.target,
  installation: admission.installation, localAssets: admission.assets,
  releaseMetadata: { channelRoot: managed ? admission.target.configRoot : admission.installationRoot, allowedOrigins: admission.services.httpOrigins },
  cliCatalog: { sources: cliMetadata.catalog_sources.map(source => String(source[1])), allowedOrigins: admission.services.httpOrigins },
  marketplace: { allowedOrigins: admission.services.httpOrigins },
  localResources: { pythonExecutable: admission.pythonExecutable, script: admission.resourcesScript, gatewayId: '' },
  secret: config.channels.websocket.tokenIssueSecret, version: admission.version,
  providerBase: admission.services.providers[0].providerBase, apiKey: admission.services.providers[0].apiKey,
  additionalProviders: admission.services.providers.slice(1), model: admission.model,
  scopedFileTools: true, scopedExecTools: process.platform === 'linux', scopedHttpTools: true, port,
}).catch(async error => { await health?.close(); throw error; });
ready = true;
maintenance = false;
console.log(JSON.stringify({ ready: true, runtime: 'typescript', pid: process.pid, rss_bytes: process.memoryUsage().rss, url: runtime.gateway.url, terminal: runtime.gateway.identity, profile: admission.profile, ...(health ? { operator: health.url } : {}) }));
let stopping = false;
function stop(reason: string): void {
  if (stopping) return;
  stopping = true;
  void Promise.all([health?.close(), runtime.close()]).then(() => { console.log(JSON.stringify({ stopped: reason })); process.exit(0); }, error => { console.error(error); process.exit(1); });
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => stop(signal));
if (managed) {
  void (async () => {
    let release: (() => void) | undefined;
    for (;;) {
      const next = await control.next();
      if (next.done) { stop('supervisor'); return; }
      const command = /^(pause|resume) ([0-9]{1,12})$/u.exec(next.value);
      if (!command) { stop('control'); return; }
      let status: 'ready' | 'released' | 'busy';
      if (command[1] === 'pause') {
        try { release = runtime.maintenance(); maintenance = true; status = 'ready'; }
        catch (error) {
          if (!(error instanceof RuntimeBusyError || error instanceof RuntimeMaintenanceError)) throw error;
          status = 'busy';
        }
      } else {
        release?.(); release = undefined;
        maintenance = false;
        status = 'released';
      }
      console.log(JSON.stringify({ maintenance_reply: Number(command[2]), status }));
    }
  })().catch(() => stop('control'));
} else {
  lines.close();
}
