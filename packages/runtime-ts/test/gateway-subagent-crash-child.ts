import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startIsolatedDevelopmentGateway } from '../src/gateway/development.ts';
import { openSessionStore } from '../src/session/open.ts';
import { addSessionMessage } from '../src/session/records.ts';
import { WorkspaceScope } from '../src/security/workspace.ts';

const root = process.argv[2], providerBase = process.argv[3];
const source = { configRoot: join(root, 'source-config'), stateRoot: join(root, 'source-state'), workspaceRoot: join(root, 'source-work') };
const target = { configRoot: join(root, 'config'), stateRoot: join(root, 'state'), workspaceRoot: join(root, 'work') };
const runtime = await startIsolatedDevelopmentGateway({ enabled: true, subagentFixture: true,
  source, target, providerBase, secret: 'synthetic', version: '0.4.2', model: 'synthetic' });
const sessions = await openSessionStore({ workspace: target.workspaceRoot, sessionsRoot: target.stateRoot });
const manager = runtime.internal.subagents!;
const scope = await WorkspaceScope.create(target.workspaceRoot, 'restricted');
const children = [];
for (const chat of ['report-restart', 'report-retired', 'report-stopped']) {
  const key = 'websocket:' + chat, parent = await sessions.state.get(key);
  addSessionMessage(parent, 'user', 'Archive this synthetic parent input');
  addSessionMessage(parent, 'assistant', 'Prior archived parent reply');
  await sessions.state.finishTurn(parent);
  await sessions.state.commitSummary(parent, 'Private prior archive summary', 2);
  const blocked = await sessions.state.get(key);
  blocked.metadata.pending_user_turn = true;
  await sessions.state.prepareInput(blocked);
  const result = await manager.create({
    owner: { key, generation: parent.generation, durable: true, logContent: false, turnId: 'synthetic-origin' },
    scope, text: 'Run ' + chat, inline: false, tools: { definitions: [], validate: () => [], execute: async () => ({ status: 'error', content: 'Unexpected tool' }) },
    runtime: { runtimeId: 'synthetic', modelName: 'synthetic', maxTokens: 128, contextWindowTokens: 16_384, temperature: 0,
      model: { chatStream: async () => ({ content: 'Private child finding for ' + chat, finish_reason: 'stop',
        reasoning_content: null, tool_calls: [], usage: null }) } },
  }, new AbortController().signal);
  const childKey = 'subagent:' + result.task_id;
  for (;;) {
    if ((await sessions.state.readHeader(childKey))?.metadata._subagent_notice_pending === true) break;
    await delay(10);
  }
  children.push({ key, childKey, id: result.task_id, generation: parent.generation });
}
process.stdout.write(JSON.stringify(children) + '\n', () => process.kill(process.pid, 'SIGKILL'));
await new Promise<never>(() => {});
