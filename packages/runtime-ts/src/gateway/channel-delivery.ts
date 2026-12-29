import type { AgentLoop, AgentRuntime } from '../agent/loop.ts';
import { InboundMessage } from '../bus/events.ts';
import type { MessageBus } from '../bus/index.ts';
import type { Json } from '../config/decoder.ts';
import type { SessionState } from '../session/state.ts';
import { automationSessionGeneration } from './automation-models.ts';
import type { GatewayChannels } from './channels.ts';
import { AutomationTurnFailure } from './cron.ts';
import type { AutomationTurn } from './cron.ts';
import { GatewayReadError } from './reads.ts';

export class GatewayChannelDelivery {
  readonly #channels: GatewayChannels;
  readonly #sessions: SessionState;
  readonly #loop: AgentLoop;
  readonly #bus: MessageBus<AgentRuntime>;
  constructor(channels: GatewayChannels, sessions: SessionState, loop: AgentLoop, bus: MessageBus<AgentRuntime>) {
    this.#channels = channels; this.#sessions = sessions; this.#loop = loop; this.#bus = bus;
  }

  async submit(turn: AutomationTurn, signal: AbortSignal): Promise<string> {
    const route = turn.destination, current = async () => automationSessionGeneration(await this.#sessions.readHeader(turn.key, signal)) === turn.generation;
    if (!route || !turn.key.startsWith(route.channel + ':') || !this.#channels.hasActive(route.channel) || !await current()) {
      throw new GatewayReadError(404, 'Bound channel session is unavailable');
    }
    signal.throwIfAborted();
    const { channel, chatId, metadata } = route;
    const message = new InboundMessage({
      channel, chatId, senderId: turn.kind, content: turn.prompt,
      sessionKeyOverride: turn.key, sessionGeneration: turn.generation, requireExistingSession: true,
      metadata: { ...metadata, _automation_turn: turn.kind, _channel_delivery: turn.id },
    });
    let outcome: Json | undefined;
    const detach = this.#bus.on('turn_completed', event => {
      if (event.context.sessionKey === turn.key && event.context.metadata._channel_delivery === turn.id) outcome = event.outcome;
    });
    try {
      const result = await this.#loop.processMessage(message, {
        signal, routeChannelEvents: false, publishAcceptance: false, publishCompletion: true, automationHistory: turn.history,
        onAutomationReady: turn.beforeSubmit,
      });
      if (!result?.content.trim()) throw new AutomationTurnFailure('empty_final_response');
      if (result.metadata._automation_stop_reason === 'max_iterations') throw new AutomationTurnFailure('max_iterations');
      if (outcome !== 'completed') throw new Error('Channel automation turn did not complete');
      const sent = await this.#channels.deliver({
        channel, chatId, content: result.content, metadata, deliveryId: turn.id,
        delivery: { runId: turn.id, sessionKey: turn.key, sessionGeneration: turn.generation },
      }, signal, current);
      if (!sent) throw new GatewayReadError(503, 'The channel did not confirm scheduled delivery');
      return result.content;
    } finally { detach(); }
  }
}
