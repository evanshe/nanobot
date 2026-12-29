/** Installed foreground entry. Source development composition cannot activate it. */
import { open, readFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { dirname, isAbsolute, join } from 'node:path';
import { GatewayPilotAdmission } from './pilot-admission.ts';
import { startIsolatedDevelopmentGateway } from './development.ts';
import { object } from '../config/decoder.ts';
import { gatewayHealthIdentity, startGatewayHealthListener } from './health-listener.ts';
import { RuntimeBusyError, RuntimeMaintenanceError } from '../bus/admission.ts';
import { openedStoragePath, sessionFiles } from '../session/files.ts';
import { canonicalStoragePath, matchesOpenedStoragePath } from '../session/location.ts';
import cliMetadata from './settings-cli-brands.json' with { type: 'json' };

// A managed wheel keeps stdin open as a lifetime pipe. The legacy installer
// ends stdin after its one installation observation.
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const control = lines[Symbol.asyncIterator]();
const first = await control.next();
if (first.done || Buffer.byteLength(first.value) > 1024 * 1024) throw new Error('installation observation exceeds capacity');
const bootstrap: unknown = JSON.parse(first.value);
const managed = object(bootstrap) && bootstrap.kind === 'wheel' ? bootstrap : undefined;
const windowsHandles: FileHandle[] = [];
if (managed && process.platform === 'win32') {
  const locks = managed.windowsLocks;
  const owner = join(dirname(process.argv[2]), 'run', 'gateway.typescript-owner.lock');
  if (!object(locks) || locks.owner !== owner || !Array.isArray(locks.shared) ||
      locks.shared.length < 2 || locks.shared.length > 1024 || !locks.shared.every(value => typeof value === 'string' && isAbsolute(value) && value.endsWith('.lock'))) {
    throw new Error('A managed Windows runtime requires its store leases');
  }
  // Retain independent range locks until the worker itself exits. The
  // supervisor's Job Object additionally contains its entire child tree.
  for (const path of [owner, ...locks.shared as string[]]) {
    if (await canonicalStoragePath(path) !== path) throw new Error('The reviewed runtime lease path changed');
    const file = await open(path, 'r+');
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || !matchesOpenedStoragePath(path, await openedStoragePath(file.fd))
        || !sessionFiles.lock(file.fd, false, path !== owner)) {
      await file.close();
      throw new Error('The reviewed runtime lease is unavailable');
    }
    windowsHandles.push(file);
  }
}
const releaseWindowsLeases = () => Promise.all(windowsHandles.map(file => file.close()));
const admission = await GatewayPilotAdmission.open(process.argv[2], managed ? managed.observation : bootstrap, managed);
const config: unknown = JSON.parse(await readFile(join(admission.target.configRoot, 'config.json'), 'utf8'));
if (!object(config) || !object(config.channels) || !object(config.channels.websocket) || typeof config.channels.websocket.tokenIssueSecret !== 'string') throw new Error('private pilot authentication configuration required');
const port = managed ? Number(config.channels.websocket.port) : process.argv[3] === undefined ? 0 : Number(process.argv[3]);
let maintenance = managed?.protected === true, ready = false;
const health = managed ? await startGatewayHealthListener({
  host: '127.0.0.1', port: Number(managed.operator_port),
  identity: gatewayHealthIdentity(managed.health, admission.version),
  status: () => ({ ready, maintenance, websocket: maintenance ? 'parked' : 'running' }),
}) : undefined;
const runtime = await startIsolatedDevelopmentGateway({
  enabled: true, protectedStartup: maintenance, pilot: admission, source: admission.source, target: admission.target,
  installation: admission.installation, localAssets: admission.assets,
  releaseMetadata: { channelRoot: managed ? admission.target.configRoot : admission.installationRoot, allowedOrigins: admission.services.httpOrigins },
  cliCatalog: { sources: cliMetadata.catalog_sources.map(source => String(source[1])), allowedOrigins: admission.services.httpOrigins },
  marketplace: { allowedOrigins: admission.services.httpOrigins },
  localResources: { pythonExecutable: admission.pythonExecutable, script: admission.resourcesScript, gatewayId: '' },
  secret: config.channels.websocket.tokenIssueSecret, version: admission.version,
  providerBase: admission.services.providers[0].providerBase, apiKey: admission.services.providers[0].apiKey,
  additionalProviders: admission.services.providers.slice(1), model: admission.model,
  scopedFileTools: !admission.shared, scopedExecTools: !admission.shared && process.platform === 'linux',
  scopedHttpTools: !admission.shared, port,
}).catch(async error => { await health?.close(); throw error; });
ready = true;
if (maintenance) {
  const decision = await control.next();
  if (decision.done || String(decision.value).trim() !== 'activate') {
    await Promise.all([health?.close(), runtime.close()]);
    await releaseWindowsLeases();
    process.exit(0);
  }
  await runtime.activate().catch(async error => { await Promise.allSettled([health?.close(), runtime.close()]); throw error; });
}
maintenance = false;
console.log(JSON.stringify({ ready: true, runtime: 'typescript', pid: process.pid, rss_bytes: process.memoryUsage().rss, url: runtime.gateway.url, terminal: runtime.gateway.identity, profile: admission.profile, ...(health ? { operator: health.url } : {}) }));
let stopping = false;
function stop(reason: string): void {
  if (stopping) return;
  stopping = true;
  void Promise.all([health?.close(), runtime.close()]).then(releaseWindowsLeases).then(() => { console.log(JSON.stringify({ stopped: reason })); process.exit(0); }, error => { console.error(error); process.exit(1); });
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
