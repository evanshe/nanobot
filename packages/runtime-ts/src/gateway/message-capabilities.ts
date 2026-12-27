import { AUTOMATION_CHAT_CAPABILITY, CLI_EXECUTION_CAPABILITY, MCP_EXECUTION_CAPABILITY, messageCapabilities } from '../../../client-events/message-capabilities.mts';
import type { ConfigObject } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
import type { GatewayCliAppsRuntime } from './cli-apps-runtime.ts';
import type { GatewayMcpRuntime } from './mcp-runtime.ts';
/** Deferred execution must refuse before scope/media preparation, receipts or model admission. */
export function rejectDeferredMessage(frame: ConfigObject, automationChat = false, mcp = false, cli = false): void {
  if ((frame.type ?? 'message') !== 'message') return;
  const capability = messageCapabilities({ userShell: frame.user_shell, cliApps: frame.cli_apps, mcpPresets: frame.mcp_presets, intent: frame.intent, modelOptions: frame.model_options }).find(required => !(required === AUTOMATION_CHAT_CAPABILITY && automationChat || required === MCP_EXECUTION_CAPABILITY && mcp || required === CLI_EXECUTION_CAPABILITY && cli));
  if (capability) throw new GatewayReadError(501, `unsupported capability: ${capability}`);
}


export function messageToolMentions(frame: ConfigObject, trusted: boolean, mcp?: GatewayMcpRuntime, cli?: GatewayCliAppsRuntime): ConfigObject {
  const result: ConfigObject = {};
  for (const [field, owner] of [['mcp_presets', mcp], ['cli_apps', cli]] as const) {
    const value = frame[field];
    if (value === undefined || Array.isArray(value) && !value.length) continue;
    if (!trusted) throw new GatewayReadError(403, 'Tool mentions require an authenticated WebUI presentation');
    if (!owner) throw new GatewayReadError(501, 'Tool mentions are unavailable');
    result[field] = owner.mentions(value);
  }
  return result;
}
