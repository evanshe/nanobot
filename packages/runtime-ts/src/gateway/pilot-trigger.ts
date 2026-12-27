/** Installed-only local queue writer. The gateway separately owns delivery. */
import { readOwnedSessionGeneration } from '../session/open.ts';
import { object } from '../config/decoder.ts';
import { AutomationStorage } from './automation-storage.ts';
import { enqueueLocalTrigger } from './local-triggers.ts';
import { GatewayPathAuthority } from './path-authority.ts';
import { GatewayPilotAdmission } from './pilot-admission.ts';
import { GatewayReadError } from './reads.ts';

try {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 1024 * 1024) throw new GatewayReadError(413, 'Trigger input exceeds capacity.');
    chunks.push(chunk);
  }
  const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!object(input) || typeof input.trigger !== 'string' || typeof input.content !== 'string') throw new GatewayReadError(400, 'Invalid trigger input.');
  const pilot = await GatewayPilotAdmission.open(process.argv[2], input.observation, input.kind === 'wheel' ? input : undefined);
  if (!pilot.services.triggers) throw new GatewayReadError(403, 'This private profile has no local trigger grant.');
  const paths = await GatewayPathAuthority.create({ source: pilot.source, target: pilot.target, packaged: pilot.packaged });
  const files = new AutomationStorage(pilot.target.configRoot, pilot.target.workspaceRoot, path => paths.automation(path), Date.now, true);
  const item = await enqueueLocalTrigger(files, input.trigger, input.content,
    key => readOwnedSessionGeneration(pilot.target.workspaceRoot, pilot.target.stateRoot, key, path => paths.storage(path)));
  console.log('Queued ' + item.trigger_id + ' (' + item.id + ')');
} catch (error) {
  console.error(error instanceof GatewayReadError ? error.message : 'Could not enqueue into the selected private profile.');
  process.exitCode = 1;
}
