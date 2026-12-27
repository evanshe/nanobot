import { AUTOMATION_CHAT_CAPABILITY, MCP_EXECUTION_CAPABILITY, messageCapabilities } from '../../../client-events/message-capabilities.mts';
import type { ConfigObject } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
import type { GatewayMcpRuntime } from './mcp-runtime.ts';
/** Deferred execution must refuse before scope/media preparation, receipts or model admission. */
export function rejectDeferredMessage(frame: ConfigObject, automationChat = false, mcp = false): void {
  if ((frame.type ?? 'message') !== 'message') return;
  const capability = messageCapabilities({ userShell: frame.user_shell, cliApps: frame.cli_apps, mcpPresets: frame.mcp_presets, intent: frame.intent, modelOptions: frame.model_options }).find(required => !(required === AUTOMATION_CHAT_CAPABILITY && automationChat || required === MCP_EXECUTION_CAPABILITY && mcp));
  if (capability) throw new GatewayReadError(501, `unsupported capability: ${capability}`);
}


export function messageToolMentions(frame: ConfigObject, trusted: boolean, mcp?: GatewayMcpRuntime): ConfigObject {
  if (frame.mcp_presets === undefined || Array.isArray(frame.mcp_presets) && frame.mcp_presets.length === 0) return {};
  if (!trusted) throw new GatewayReadError(403, 'MCP mentions require an authenticated WebUI presentation');
  if (!mcp) throw new GatewayReadError(501, 'MCP mentions are unavailable');
  return { mcp_presets: mcp.mentions(frame.mcp_presets) };
}
