import { randomUUID } from 'node:crypto';
import type { AgentLoop, AgentRuntime } from '../agent/loop.ts';
import type { InboundMessage, OutboundMessage } from '../bus/events.ts';
import type { SessionState } from '../session/state.ts';
import { commitCommandDisplay } from './command-display.ts';
import { gatewayCommandRequest } from './help-command.ts';
import type { GatewayHelpCommands } from './help-command.ts';
import type { GatewayModelCommands } from './model-command.ts';
import type { GatewaySessionCommands } from './session-commands.ts';
import type { GatewayStatusCommands } from './status-command.ts';

type Owners = {
  sessions: SessionState; loop: AgentLoop; help: GatewayHelpCommands; models: GatewayModelCommands;
  status: GatewayStatusCommands; commands: GatewaySessionCommands;
};

/** Non-WebUI command receipts use the regular channel route and the shared session owner. */
export class GatewayChannelCommands {
  readonly #owners: Owners;
  constructor(owners: Owners) { this.#owners = owners; }

  async run(message: InboundMessage, signal: AbortSignal): Promise<OutboundMessage<AgentRuntime> | undefined> {
    const request = gatewayCommandRequest(message.content);
    if (!request || request.kind === 'pairing' || request.kind === 'trigger' || request.kind === 'dream') return undefined;
    const { sessions, loop, help, models, status, commands } = this.#owners;
    const { channel, chatId, metadata, sessionKey } = message;
    const locale = typeof metadata.locale === 'string' ? metadata.locale : undefined;
    const envelope = { channel, chatId, metadata };
    const turn = randomUUID().replaceAll('-', '');
    signal.throwIfAborted();
    if (request.kind === 'new') await loop.stopSession(sessionKey);
    const session = await sessions.get(sessionKey);
    if (request.kind === 'new') {
      const receipt = await commands.reset(session, turn, locale, signal);
      return { ...envelope, content: String(receipt.reply.text), event: { kind: 'command_result', command: '/new', parts: [], outcome: 'session_reset' } };
    }
    if (request.kind === 'compact') {
      const result = await commands.compact(session, turn, locale, signal, { channel, chatId, metadata });
      return { ...envelope, content: result ?? 'Session compacted.' };
    }
    const prepared = request.kind === 'help' ? await help.prepare(locale)
      : request.kind === 'model' ? await models.prepare(session.metadata, request.args, locale)
      : await status.prepare(session, 0, locale, signal);
    if (request.kind === 'model') await commitCommandDisplay(sessions, session, prepared, message.content, turn, signal, { recordExchange: false });
    return { ...envelope, content: prepared.text, event: prepared.event };
  }
}
