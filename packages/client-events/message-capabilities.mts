/** Execution extensions are independent of ordinary chat, saved settings and scoped tools. */
export const USER_SHELL_CAPABILITY = "webui.user-shell.v1";
export const CLI_EXECUTION_CAPABILITY = "webui.cli-apps.execution.v1";
export const MCP_EXECUTION_CAPABILITY = "webui.mcp.execution.v1";
export const AUTOMATION_CHAT_CAPABILITY = "webui.automation-chat.v1";
export function messageCapabilities(value: { userShell?: unknown; cliApps?: unknown; mcpPresets?: unknown; intent?: unknown }): string[] {
  const requirements: string[] = [];
  if (value.userShell !== undefined && value.userShell !== false) requirements.push(USER_SHELL_CAPABILITY);
  if (value.cliApps !== undefined && (!Array.isArray(value.cliApps) || value.cliApps.length)) requirements.push(CLI_EXECUTION_CAPABILITY);
  if (value.mcpPresets !== undefined && (!Array.isArray(value.mcpPresets) || value.mcpPresets.length)) requirements.push(MCP_EXECUTION_CAPABILITY);
  if (value.intent !== undefined) requirements.push(AUTOMATION_CHAT_CAPABILITY);
  return requirements;
}
export function gatewayCapabilities(terminal: unknown): string[] {
  if (!terminal || typeof terminal !== "object" || !("webui" in terminal)) return [];
  const webui = terminal.webui;
  if (!webui || typeof webui !== "object" || !("capabilities" in webui) || !Array.isArray(webui.capabilities) || !webui.capabilities.every((item: unknown) => typeof item === "string")) return [];
  return [...new Set<string>(webui.capabilities)];
}
