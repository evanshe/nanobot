import { AUTOMATION_CHAT_CAPABILITY, messageCapabilities } from '../../../client-events/message-capabilities.mts';
import type { ConfigObject } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
/** Deferred execution must refuse before scope/media preparation, receipts or model admission. */
export function rejectDeferredMessage(frame: ConfigObject, automationChat = false): void {
  if ((frame.type ?? 'message') !== 'message') return;
  const capability = messageCapabilities({ userShell: frame.user_shell, cliApps: frame.cli_apps, mcpPresets: frame.mcp_presets, intent: frame.intent, modelOptions: frame.model_options }).find(required => required !== AUTOMATION_CHAT_CAPABILITY || !automationChat);
  if (capability) throw new GatewayReadError(501, `unsupported capability: ${capability}`);
}
