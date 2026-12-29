import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentLoop, ContextBuilder, MessageBus, openSessionStore, addSessionMessage, InboundMessage } from '@nanobot/runtime';
import type { AgentRuntime, ChatResponse } from '@nanobot/runtime';
const opened = await openSessionStore({ workspace: process.argv[2], sessionsRoot: process.argv[3] });
if (process.argv[4] === 'followup') {
  const session = await opened.state.get('websocket:follow-up-reopen');
  const id = await opened.state.queueFollowup(session.key, new InboundMessage({ channel: 'websocket',
    chatId: 'follow-up-reopen', senderId: 'synthetic', content: 'durable queued input', sessionGeneration: session.generation,
    metadata: { _recovery_followup_id: process.argv[5] } }));
  process.stdout.write(JSON.stringify({ id, generation: session.generation }) + '\n', () => process.kill(process.pid, 'SIGKILL'));
  await new Promise<never>(() => {});
}
if (process.argv[4] === 'subagent' || process.argv[4] === 'subagent-resume') {
  const workspace = process.argv[2], key = 'websocket:report-reopen', resume = process.argv[4] === 'subagent-resume';
  const answer: ChatResponse = { content: null, finish_reason: 'tool_calls', reasoning_content: null, tool_calls: [{
    id: 'already-executed', name: 'record_once', arguments: {}, extra_content: null, provider_specific_fields: null,
    function_provider_specific_fields: null,
  }], usage: null };
  let start!: () => void, release!: () => void;
  const firstRequest = new Promise<void>(resolve => { start = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  const bus = new MessageBus<AgentRuntime>();
  const loop = new AgentLoop({ bus, state: opened.state, context: new ContextBuilder(workspace), dataDirectory: join(workspace, 'data'),
    tools: { definitions: [{ type: 'function', function: { name: 'record_once', parameters: { type: 'object' } } }],
      validate: () => [], execute: async () => {
        await appendFile(join(workspace, 'report-tool.txt'), 'executed\n');
        return { status: 'ok', content: 'Synthetic tool result' };
      } },
    runtimeForSession: async () => ({ runtimeId: 'fixture', modelName: 'fixture', model: { chatStream: async (request): Promise<ChatResponse> => {
      if (++requests === 1 && !resume) {
        start();
        await released;
        return { ...answer, providerState: { kind: 'openai_responses', provider: 'openai', model: 'fixture', version: 1,
          pending_messages: [], payload: { cursor: 'stale' } } };
      }
      process.stdout.write(JSON.stringify(request) + '\n', () => process.kill(process.pid, 'SIGKILL'));
      await new Promise<never>(() => {});
      throw new Error('fixture must terminate before receiving a response');
    } }, maxTokens: 32, temperature: 0.7, contextWindowTokens: 100_000, providerStateEnabled: true }),
  });
  const session = await opened.state.get(key);
  if (resume) {
    const [candidate] = await loop.scanRecovery('websocket:');
    await loop.resumeSession(key, { recoveryId: candidate.recoveryId, confirmed: true, expectedGeneration: session.generation,
      channel: 'websocket', chatId: 'report-reopen' });
  } else {
    const active = loop.processDirect('finish the parent goal', { channel: 'websocket', chatId: 'report-reopen', sessionKey: key });
    await firstRequest;
    const accepted = loop.offerSubagentResult(key, session.generation, 'synthetic-child', 'A private child report', new AbortController().signal);
    release();
    await Promise.all([active, accepted]);
  }
  throw new Error('fixture did not reach the model after durable report admission');
}
const session = await opened.state.get('websocket:crashed');
addSessionMessage(session, 'user', 'finish the accepted input'); session.metadata.pending_user_turn = true;
await opened.state.prepareInput(session);
addSessionMessage(session, 'assistant', 'uncommitted scratch answer'); session.metadata.uncommitted = true;
session.providerState = { kind: 'openai_responses', provider: 'openai', model: 'model', version: 1, payload: { cursor: 'synthetic' }, pending_messages: [] };
await opened.state.checkpointView(session, { phase: 'final_response', provider_state_checkpoint_version: 'v1', preceding_messages: [], assistant_message: { role: 'assistant', content: 'durable final answer', timestamp: '2026-01-01T00:00:03' }, completed_tool_results: [], pending_tool_calls: [] });
process.stdout.write(JSON.stringify({ generation: session.generation }) + '\n', () => process.kill(process.pid, 'SIGKILL'));
